import { webcrypto } from "node:crypto";
import { generateKeyPairSync } from "node:crypto";
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";

import {
  HostedBillingStatus,
  Prisma,

  type HostedMemberIdentity,
} from "@prisma/client";
import {
  buildHostedSecureBoxAad,
  findHostedDomainRootWrap,
  getHostedDomainRootEnvelopeBody,
  HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA,
  parseHostedDomainRootKeyEnvelope,
  parseSerializedHostedSecureBoxEnvelope,
  sealHostedSecureBox,
  serializeHostedSecureBoxEnvelope,
  unwrapHostedDomainRootKeyForRecipient,
  verifyHostedDomainRootEnvelopeSignatureWithPublicKey,
  type HostedDomainRootKeyEnvelopeV1,
} from "@murphai/runtime-state";
import { afterEach, expect, test, vi } from "vitest";

import {
  decryptHostedWebNullableFields,
  decryptHostedWebNullableString,
  decryptHostedWebNullableStrings,
  encryptHostedWebNullableString,
} from "../src/lib/hosted-web/encryption";
import {
  readHostedMemberAssistantNotificationState,
  readHostedMemberVerifiedEmailSnapshots,
} from "../src/lib/hosted-onboarding/hosted-member-store";
import {
  buildHostedMemberIdentityPrivateColumns,
  buildHostedMemberRoutingPrivateColumns,
} from "../src/lib/hosted-onboarding/member-private-codecs";
import {
  openHostedUserSecureBoxStringFromPreparedRoot,
  openHostedUserSecureBoxStrings,
  openHostedUserSecureBoxStringsWithPreparedRoots,
  prewarmHostedUserSecureBoxStrings,
  sealHostedUserSecureBoxStrings,
  setHostedSecureBoxStringTestCodecForTests,
} from "../src/lib/hosted-crypto/secure-box";
import { encryptHostedMailboxPayloadString } from "../src/lib/hosted-mailbox/encryption";
import {
  decodeHostedMailboxStoredPayloads,
  HOSTED_MAILBOX_ITEM_PAYLOAD_SCHEMA,
} from "../src/lib/hosted-mailbox/store";
import type {
  GcpKmsAsymmetricSignInput,
  GcpKmsDecryptInput,
  GcpKmsEncryptInput,
  HostedGcpKmsClient,
} from "../src/lib/hosted-crypto/gcp-kms";
import type { HostedConnectionRecord } from "../src/lib/device-sync/prisma-store/connection-records";
import {
  encryptHostedConnectionSecret,
  readHostedRuntimeConnectionSecretMaterial,
} from "../src/lib/device-sync/prisma-store/connection-secrets";

const AUTHORITY_KEY_VERSION =
  "projects/murph-test/locations/global/keyRings/ring/cryptoKeys/sign/cryptoKeyVersions/1";
const WEB_WRAP_KEY_NAME =
  "projects/murph-test/locations/global/keyRings/ring/cryptoKeys/wrap";
const decodeText = TextDecoder.prototype.decode;

const gcpKmsMock = vi.hoisted(() => ({
  client: null as HostedGcpKmsClient | null,
}));

vi.mock("../src/lib/hosted-crypto/gcp-kms", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/hosted-crypto/gcp-kms")>();
  return {
    ...actual,
    createHostedGcpKmsClientFromEnv: () => {
      if (!gcpKmsMock.client) {
        throw new Error("Hosted crypto GCP KMS test client was not configured.");
      }
      return gcpKmsMock.client;
    },
  };
});


afterEach(() => {
  gcpKmsMock.client = null;
  restoreHostedSecureBoxTestCodec();
  vi.unstubAllEnvs();
});

test("web runtime crypto context reads already-provisioned signed ingress and runtime envelopes", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = generateKeyPairSync("ml-kem-768");
  const standbySigner = await generateAuthoritySigningKeyPair();
  const standbyCloudflareRecipient = await generateKemKeyPair();
  const encryptCalls: GcpKmsEncryptInput[] = [];
  const signCalls: GcpKmsAsymmetricSignInput[] = [];
  gcpKmsMock.client = createLocalKmsClient({
    encryptCalls,
    signCalls,
    signer: signer.privateKey,
  });
  stubHostedCryptoEnv({
    authorityVerifyKeyringJson: JSON.stringify({
      "projects/murph-test/locations/global/keyRings/ring/cryptoKeys/sign/cryptoKeyVersions/2": {
        publicKeyPem: standbySigner.publicKeyPem,
        status: "verify_only",
      },
    }),
    cloudflarePublicKeyringJson: JSON.stringify({
      "cloudflare-automation:v2": {
        publicJwk: standbyCloudflareRecipient.publicJwk,
        recipient: "cloudflare-automation-secret",
        status: "disabled",
      },
    }),
    cloudflarePublicJwk: cloudflareRecipient.publicKey.export({ format: "jwk" }),
    signerPublicKeyPem: signer.publicKeyPem,
  });

  const {
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    readHostedRuntimeCryptoContextForWorker,
    readHostedRuntimeIngressCryptoContextForWorker,
  } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const tx = createCapturingTransaction();

  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "ingress",
    prisma: tx.prisma,
    reason: "test.provision",
    userId: "member-test-1",
  });
  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "runtime",
    prisma: tx.prisma,
    reason: "test.provision",
    userId: "member-test-1",
  });
  const persistedBeforeRead = tx.persistedEnvelopes.length;

  const ingressOnlyQuery = vi.spyOn(tx.prisma, "$queryRaw");
  const ingressOnly = await readHostedRuntimeIngressCryptoContextForWorker({
    prisma: tx.prisma, userId: "member-test-1",
  });
  expect(ingressOnlyQuery).toHaveBeenCalledTimes(1);
  expect(ingressOnly.envelopes).toEqual({ ingress: tx.persistedEnvelopes.find((entry) => entry.domain === "ingress") });
  expect(ingressOnly.cacheMaxAgeMs).toBe(300_000);
  expect(ingressOnly.cryptoContextVersion).toMatch(/^hccv_[0-9a-f]{32}$/u);
  ingressOnlyQuery.mockRestore();

  // The batch must select by domain, independent of database row order.
  tx.persistedEnvelopes.reverse();
  const contextQuery = vi.spyOn(tx.prisma, "$queryRaw");
  const context = await readHostedRuntimeCryptoContextForWorker({
    prisma: tx.prisma,
    userId: "member-test-1",
  });
  expect(contextQuery).toHaveBeenCalledTimes(1);
  contextQuery.mockRestore();

  assert.equal(context.schema, "murph.hosted-runtime-crypto-context.v1");
  assert.equal(context.userId, "member-test-1");
  assert.equal(context.cacheMaxAgeMs, 5 * 60 * 1000);
  assert.match(context.cryptoContextVersion, /^hccv_[0-9a-f]{32}$/u);
  assert.equal(context.envelopes.ingress.domain, "ingress");
  assert.equal(context.envelopes.runtime.domain, "runtime");
  assert.deepEqual(context.envelopes, {
    ingress: tx.persistedEnvelopes.find((envelope) => envelope.domain === "ingress"),
    runtime: tx.persistedEnvelopes.find((envelope) => envelope.domain === "runtime"),
  });
  assert.equal(tx.persistedEnvelopes.length, persistedBeforeRead);
  assert.deepEqual(
    tx.persistedEnvelopes.map((envelope) => envelope.domain).sort(),
    ["ingress", "runtime"],
  );

  await expect(
    verifyHostedDomainRootEnvelopeSignatureWithPublicKey({
      envelope: context.envelopes.ingress,
      publicKeyPem: signer.publicKeyPem,
    }),
  ).resolves.toBe(true);
  await expect(
    verifyHostedDomainRootEnvelopeSignatureWithPublicKey({
      envelope: context.envelopes.runtime,
      publicKeyPem: signer.publicKeyPem,
    }),
  ).resolves.toBe(true);

  assert.ok(
    findHostedDomainRootWrap({
      envelope: context.envelopes.ingress,
      recipient: "web-ingress-kms",
    }),
  );

  assert.equal(
    findHostedDomainRootWrap({
      envelope: context.envelopes.runtime,
      recipient: "web-control-kms",
    }),
    null,
  );
  assert.equal(
    findHostedDomainRootWrap({
      envelope: context.envelopes.runtime,
      recipient: "web-device-kms",
    }),
    null,
  );
  assert.equal(
    findHostedDomainRootWrap({
      envelope: context.envelopes.runtime,
      recipient: "web-ingress-kms",
    }),
    null,
  );
  for (const envelope of Object.values(context.envelopes)) {
    assert.equal(envelope.generation, 1);
    const wrap = findHostedDomainRootWrap({ envelope, recipient: "cloudflare-automation-secret" });
    assert.equal(wrap?.kind, "ml-kem-768-hkdf-sha256-aes-256-gcm");
  }

  assert.equal(encryptCalls.length, 1);
  assert.equal(encryptCalls[0]?.keyName, WEB_WRAP_KEY_NAME);
  assert.match(encryptCalls[0]?.additionalAuthenticatedData, /"domain":"ingress"/u);
  assert.equal(signCalls.length, 2);
  assert.ok(signCalls.every((call) => call.message.every((byte) => byte === 0)));
});

test("detects whether all active hosted crypto domain roots exist for a user", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  gcpKmsMock.client = createLocalKmsClient({
    encryptCalls: [],
    signCalls: [],
    signer: signer.privateKey,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });

  const {
    hasActiveHostedCryptoDomainRootsForUserTx,
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    provisionPreparedHostedCryptoDomainRootsTx,
  } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const tx = createCapturingTransaction();

  await expect(hasActiveHostedCryptoDomainRootsForUserTx({
    tx: tx.prisma,
    userId: "member-test-1",
  })).resolves.toBe(false);

  for (const domain of ["control", "device", "ingress"] as const) {
    await provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain,
      prisma: tx.prisma,
      reason: "test.partial-activation",
      userId: "member-test-1",
    });
  }

  await expect(hasActiveHostedCryptoDomainRootsForUserTx({
    tx: tx.prisma,
    userId: "member-test-1",
  })).resolves.toBe(false);

  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "runtime",
    prisma: tx.prisma,
    reason: "test.partial-activation",
    userId: "member-test-1",
  });
  tx.markEnvelopeInactive({
    domain: "device",
    userId: "member-test-1",
  });

  await expect(hasActiveHostedCryptoDomainRootsForUserTx({
    tx: tx.prisma,
    userId: "member-test-1",
  })).resolves.toBe(false);

  tx.markEnvelopeActive({
    domain: "device",
    userId: "member-test-1",
  });

  await provisionPreparedHostedCryptoDomainRootsTx({
    prepared: new Map(),
    reason: "test.activation",
    tx: tx.prisma,
    userId: "member-test-1",
  });

  await expect(hasActiveHostedCryptoDomainRootsForUserTx({
    tx: tx.prisma,
    userId: "member-test-1",
  })).resolves.toBe(true);
});

test("reads a maximum activation root set with one narrow query and no KMS", async () => {
  const { readUserIdsWithActiveHostedCryptoDomainRootsTx } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const memberIds = Array.from({ length: 32 }, (_, index) => `member-batch-${index}`);
  const queryRaw = vi.fn(async (query: Prisma.Sql) => {
    expect(query).toBeDefined();
    return [
      { userId: memberIds[0] },
      { userId: memberIds[31] },
    ];
  });

  await expect(readUserIdsWithActiveHostedCryptoDomainRootsTx({
    tx: { $queryRaw: queryRaw } as never,
    userIds: memberIds,
  })).resolves.toEqual(new Set([memberIds[0], memberIds[31]]));

  expect(queryRaw).toHaveBeenCalledTimes(1);
  const query = queryRaw.mock.calls[0]?.[0] as Prisma.Sql | undefined;
  expect(query?.sql).toContain('SELECT user_id AS "userId"');
  expect(query?.sql).toContain("GROUP BY user_id");
  expect(query?.sql).toContain("HAVING COUNT(DISTINCT domain)");
  expect(query?.sql).not.toContain("signed_envelope_json");
  expect(query?.sql).not.toContain("root_key_id");
  expect(query?.values).toEqual(expect.arrayContaining(memberIds));
  expect(gcpKmsMock.client).toBeNull();
});

test("signs hosted domain root envelopes before the provisioning transaction opens", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const steps: string[] = [];
  gcpKmsMock.client = createStepRecordingKmsClient({
    client: createLocalKmsClient({
      encryptCalls: [],
      signCalls: [],
      signer: signer.privateKey,
    }),
    steps,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });

  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const recorder = createStepRecordingTransaction(steps);

  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control",
    prisma: recorder.prisma,
    reason: "test.two-phase",
    userId: "member-test-two-phase",
  });

  assert.deepEqual(steps, [
    "db.read-active-root-snapshot",
    "kms.encrypt",
    "kms.asymmetric-sign",
    "transaction.begin",
    "db.advisory-lock",
    "db.read-active-envelope",
    "db.insert-envelope",
    "db.insert-audit",
    "transaction.commit",
  ]);
  assert.equal(recorder.persistedEnvelopes.length, 1);
});

test("prepared hosted domain root candidates stay behind the advisory lock and re-read", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const steps: string[] = [];
  gcpKmsMock.client = createStepRecordingKmsClient({
    client: createLocalKmsClient({
      encryptCalls: [],
      signCalls: [],
      signer: signer.privateKey,
    }),
    steps,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });

  const {
    prepareHostedCryptoDomainRootCandidates,
    provisionPreparedHostedCryptoDomainRootsTx,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const recorder = createStepRecordingTransaction(steps);

  const prepared = await prepareHostedCryptoDomainRootCandidates({
    prisma: recorder.prisma,
    userId: "member-test-prepared",
  });
  assert.deepEqual([...prepared.keys()].sort(), ["control", "device", "ingress", "runtime"]);

  steps.length = 0;
  await provisionPreparedHostedCryptoDomainRootsTx({
    prepared,
    reason: "test.prepared-activation",
    tx: recorder.prisma,
    userId: "member-test-prepared",
  });

  assert.deepEqual(steps, [
    "db.advisory-lock",
    "db.read-active-envelope",
    "db.insert-envelope",
    "db.insert-audit",
    "db.advisory-lock",
    "db.read-active-envelope",
    "db.insert-envelope",
    "db.insert-audit",
    "db.advisory-lock",
    "db.read-active-envelope",
    "db.insert-envelope",
    "db.insert-audit",
    "db.advisory-lock",
    "db.read-active-envelope",
    "db.insert-envelope",
    "db.insert-audit",
  ]);
  assert.deepEqual(
    recorder.persistedEnvelopes.map((envelope) => envelope.domain).sort(),
    ["control", "device", "ingress", "runtime"],
  );
});

test("candidate preparation drains every started KMS operation before returning the first failure", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const encryptCalls: GcpKmsEncryptInput[] = [];
  const signCalls: GcpKmsAsymmetricSignInput[] = [];
  const baseClient = createLocalKmsClient({
    encryptCalls,
    signCalls,
    signer: signer.privateKey,
  });
  const firstError = new Error("First observed candidate KMS failure.");
  const laterError = new Error("Later candidate KMS failure.");
  const observedPlaintexts: Uint8Array[] = [];
  let encryptCallCount = 0;
  let releaseSlowEncrypt: (() => void) | undefined;
  let slowEncryptStarted = false;
  const slowEncrypt = new Promise<void>((resolve) => {
    releaseSlowEncrypt = resolve;
  });
  gcpKmsMock.client = {
    ...baseClient,
    async encrypt(input) {
      encryptCallCount += 1;
      observedPlaintexts.push(input.plaintext);
      if (encryptCallCount === 1) {
        slowEncryptStarted = true;
        await slowEncrypt;
        throw laterError;
      }
      if (encryptCallCount === 2) {
        throw firstError;
      }
      return baseClient.encrypt(input);
    },
  };
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });
  const { prepareHostedCryptoDomainRootCandidates } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const recorder = createCapturingTransaction();

  const preparation = prepareHostedCryptoDomainRootCandidates({
    prisma: recorder.prisma,
    userId: "member-test-candidate-drain",
  });
  let preparationSettled = false;
  void preparation.then(
    () => {
      preparationSettled = true;
    },
    () => {
      preparationSettled = true;
    },
  );

  await vi.waitFor(() => {
    expect(slowEncryptStarted).toBe(true);
    expect(encryptCallCount).toBeGreaterThanOrEqual(2);
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(preparationSettled).toBe(false);
  if (!releaseSlowEncrypt) {
    throw new Error("Expected the slow candidate KMS gate.");
  }
  releaseSlowEncrypt();

  await expect(preparation).rejects.toBe(firstError);
  expect(encryptCallCount).toBe(3);
  expect(encryptCalls.length).toBeGreaterThanOrEqual(1);
  expect(observedPlaintexts.every((plaintext) =>
    plaintext.every((byte) => byte === 0)
  )).toBe(true);
});

test("candidate preparation bounds signing work to the requested concurrency", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const encryptCalls: GcpKmsEncryptInput[] = [];
  const signCalls: GcpKmsAsymmetricSignInput[] = [];
  const operationMetrics = createLocalKmsOperationMetrics();
  gcpKmsMock.client = createLocalKmsClient({
    encryptCalls,
    operationMetrics,
    signCalls,
    signer: signer.privateKey,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });
  const { prepareHostedCryptoDomainRootCandidates } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const recorder = createCapturingTransaction();

  const prepared = await prepareHostedCryptoDomainRootCandidates({
    maxConcurrency: 2,
    prisma: recorder.prisma,
    userId: "member-test-bounded-candidate-signing",
  });

  assert.deepEqual([...prepared.keys()], [
    "control",
    "device",
    "ingress",
    "runtime",
  ]);
  assert.equal(encryptCalls.length, 3);
  assert.equal(signCalls.length, 4);
  assert.equal(operationMetrics.callCount, 7);
  assert.equal(operationMetrics.maxConcurrent, 2);

  const reused = await prepareHostedCryptoDomainRootCandidates({
    maxConcurrency: 2,
    prisma: recorder.prisma,
    reusableCandidates: prepared,
    userId: "member-test-bounded-candidate-signing",
  });
  assert.deepEqual(
    [...reused].map(([domain, envelope]) => [domain, envelope.rootKeyId]),
    [...prepared].map(([domain, envelope]) => [domain, envelope.rootKeyId]),
  );
  assert.equal(operationMetrics.callCount, 7);
});

test("candidate preparation rejects a non-positive concurrency bound", async () => {
  const { prepareHostedCryptoDomainRootCandidates } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const recorder = createCapturingTransaction();

  await expect(prepareHostedCryptoDomainRootCandidates({
    maxConcurrency: 0,
    prisma: recorder.prisma,
    userId: "member-test-invalid-candidate-concurrency",
  })).rejects.toThrow(/positive integer/u);
});

test("legacy transaction provisioning prepares every candidate before its first advisory lock", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const encryptCalls: GcpKmsEncryptInput[] = [];
  const signCalls: GcpKmsAsymmetricSignInput[] = [];
  const operationMetrics = createLocalKmsOperationMetrics();
  const steps: string[] = [];
  gcpKmsMock.client = createStepRecordingKmsClient({
    client: createLocalKmsClient({
      encryptCalls,
      operationMetrics,
      signCalls,
      signer: signer.privateKey,
    }),
    steps,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });

  const { provisionHostedCryptoDomainRootsForUserTx } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const recorder = createStepRecordingTransaction(steps);

  await provisionHostedCryptoDomainRootsForUserTx({
    reason: "test.legacy-transaction-bridge",
    tx: recorder.prisma,
    userId: "member-test-legacy-bridge",
  });

  const firstAdvisoryLock = steps.indexOf("db.advisory-lock");
  assert.notEqual(firstAdvisoryLock, -1);
  assert.equal(steps[0], "db.read-active-root-snapshot");
  assert.ok(
    steps.slice(0, firstAdvisoryLock).some((step) => step.startsWith("kms.")),
  );
  assert.ok(
    steps.slice(firstAdvisoryLock).every((step) => !step.startsWith("kms.")),
  );
  assert.equal(encryptCalls.length, 3);
  assert.equal(signCalls.length, 4);
  assert.equal(operationMetrics.callCount, 7);
  assert.ok(operationMetrics.maxConcurrent >= 1);
  assert.ok(operationMetrics.maxConcurrent <= 4);
  assert.equal(steps.filter((step) => step === "db.advisory-lock").length, 4);
  assert.equal(recorder.persistedEnvelopes.length, 4);
});

test("legacy Family transaction provisioning drains candidate failures before rollback", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const encryptCalls: GcpKmsEncryptInput[] = [];
  const signCalls: GcpKmsAsymmetricSignInput[] = [];
  const baseClient = createLocalKmsClient({
    encryptCalls,
    signCalls,
    signer: signer.privateKey,
  });
  const firstError = new Error("First observed Family activation KMS failure.");
  const laterError = new Error("Later Family activation KMS failure.");
  let encryptCallCount = 0;
  let releaseSlowEncrypt: (() => void) | undefined;
  const slowEncrypt = new Promise<void>((resolve) => {
    releaseSlowEncrypt = resolve;
  });
  gcpKmsMock.client = {
    ...baseClient,
    async encrypt(input) {
      encryptCallCount += 1;
      if (encryptCallCount === 1) {
        await slowEncrypt;
        throw laterError;
      }
      if (encryptCallCount === 2) {
        throw firstError;
      }
      return baseClient.encrypt(input);
    },
  };
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });
  const { provisionHostedCryptoDomainRootsForUserTx } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const steps: string[] = [];
  const recorder = createStepRecordingTransaction(steps);
  const transactionSteps: string[] = ["transaction.begin"];
  const transaction = provisionHostedCryptoDomainRootsForUserTx({
    reason: "test.family-activation-legacy-bridge",
    tx: recorder.prisma,
    userId: "member-test-family-activation-drain",
  }).then(
    () => {
      transactionSteps.push("transaction.commit");
    },
    (error: unknown) => {
      transactionSteps.push("transaction.rollback");
      throw error;
    },
  );
  let transactionSettled = false;
  void transaction.then(
    () => {
      transactionSettled = true;
    },
    () => {
      transactionSettled = true;
    },
  );

  await vi.waitFor(() => expect(encryptCallCount).toBeGreaterThanOrEqual(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(transactionSettled).toBe(false);
  expect(transactionSteps).toEqual(["transaction.begin"]);
  expect(steps).not.toContain("db.advisory-lock");
  expect(recorder.persistedEnvelopes).toHaveLength(0);
  if (!releaseSlowEncrypt) {
    throw new Error("Expected the slow Family activation KMS gate.");
  }
  releaseSlowEncrypt();

  await expect(transaction).rejects.toBe(firstError);
  expect(transactionSteps).toEqual(["transaction.begin", "transaction.rollback"]);
  expect(steps).not.toContain("db.advisory-lock");
  expect(recorder.persistedEnvelopes).toHaveLength(0);

  gcpKmsMock.client = baseClient;
  await expect(provisionHostedCryptoDomainRootsForUserTx({
    reason: "test.family-activation-legacy-bridge-retry",
    tx: recorder.prisma,
    userId: "member-test-family-activation-drain",
  })).resolves.toBeUndefined();
  expect(recorder.persistedEnvelopes).toHaveLength(4);
});

test("prepared-only provisioning fails closed without signing inside the transaction", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const encryptCalls: GcpKmsEncryptInput[] = [];
  const signCalls: GcpKmsAsymmetricSignInput[] = [];
  const steps: string[] = [];
  gcpKmsMock.client = createStepRecordingKmsClient({
    client: createLocalKmsClient({
      encryptCalls,
      signCalls,
      signer: signer.privateKey,
    }),
    steps,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });

  const {
    HostedCryptoDomainRootCandidateRequiredError,
    provisionPreparedHostedCryptoDomainRootsTx,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const recorder = createStepRecordingTransaction(steps);

  await expect(provisionPreparedHostedCryptoDomainRootsTx({
    prepared: new Map(),
    reason: "test.missing-prepared-candidate",
    tx: recorder.prisma,
    userId: "member-test-missing-candidate",
  })).rejects.toBeInstanceOf(HostedCryptoDomainRootCandidateRequiredError);

  assert.deepEqual(steps, [
    "db.advisory-lock",
    "db.read-active-envelope",
  ]);
  assert.equal(encryptCalls.length, 0);
  assert.equal(signCalls.length, 0);
  assert.equal(recorder.persistedEnvelopes.length, 0);
});

test("discards a prepared hosted domain root candidate when another writer wins the race", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const encryptCalls: GcpKmsEncryptInput[] = [];
  gcpKmsMock.client = createLocalKmsClient({
    encryptCalls,
    signCalls: [],
    signer: signer.privateKey,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });

  const {
    prepareHostedCryptoDomainRootCandidates,
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    provisionPreparedHostedCryptoDomainRootsTx,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const tx = createCapturingTransaction();

  const prepared = await prepareHostedCryptoDomainRootCandidates({
    prisma: tx.prisma,
    userId: "member-test-race",
  });

  // Another writer commits the control root between phase one and phase two.
  const winner = await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control",
    prisma: tx.prisma,
    reason: "test.race-winner",
    userId: "member-test-race",
  });
  assert.notEqual(winner.rootKeyId, prepared.get("control")?.rootKeyId);

  await provisionPreparedHostedCryptoDomainRootsTx({
    prepared,
    reason: "test.race",
    tx: tx.prisma,
    userId: "member-test-race",
  });

  const controlEnvelopes = tx.persistedEnvelopes.filter((envelope) =>
    envelope.domain === "control");
  assert.equal(controlEnvelopes.length, 1);
  assert.equal(controlEnvelopes[0]?.rootKeyId, winner.rootKeyId);
  for (const domain of ["device", "ingress", "runtime"] as const) {
    const persisted = tx.persistedEnvelopes.filter((envelope) => envelope.domain === domain);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0]?.rootKeyId, prepared.get(domain)?.rootKeyId);
  }

  // The discarded candidate's plaintext root key is zeroized like every other,
  // so losing the race never leaves usable key material behind.
  assert.ok(encryptCalls.length >= 4);
  for (const call of encryptCalls) {
    assert.ok(call.plaintext.every((byte) => byte === 0));
  }
});

test("rejects a prepared hosted domain root candidate bound to another user before any database work", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const steps: string[] = [];
  gcpKmsMock.client = createStepRecordingKmsClient({
    client: createLocalKmsClient({
      encryptCalls: [],
      signCalls: [],
      signer: signer.privateKey,
    }),
    steps,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });

  const {
    prepareHostedCryptoDomainRootCandidates,
    provisionPreparedHostedCryptoDomainRootsTx,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const recorder = createStepRecordingTransaction(steps);

  const prepared = await prepareHostedCryptoDomainRootCandidates({
    prisma: recorder.prisma,
    userId: "member-test-other",
  });

  steps.length = 0;
  await expect(provisionPreparedHostedCryptoDomainRootsTx({
    prepared,
    reason: "test.mismatched-candidate-user",
    tx: recorder.prisma,
    userId: "member-test-mine",
  })).rejects.toThrow(/does not match the requested user\/domain/u);
  // Rejecting after the advisory lock or the re-read would still refuse the
  // insert, but it would take a per-domain lock on behalf of a candidate the
  // caller was never allowed to submit. The guard has to run first.
  assert.deepEqual(steps, []);
  assert.equal(recorder.persistedEnvelopes.length, 0);
});

test("rejects a prepared hosted domain root candidate bound to another domain before any database work", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const steps: string[] = [];
  gcpKmsMock.client = createStepRecordingKmsClient({
    client: createLocalKmsClient({
      encryptCalls: [],
      signCalls: [],
      signer: signer.privateKey,
    }),
    steps,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });

  const {
    prepareHostedCryptoDomainRootCandidates,
    provisionPreparedHostedCryptoDomainRootsTx,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const recorder = createStepRecordingTransaction(steps);

  const prepared = await prepareHostedCryptoDomainRootCandidates({
    prisma: recorder.prisma,
    userId: "member-test-crossed-domain",
  });
  const deviceCandidate = prepared.get("device");
  assert.ok(deviceCandidate);

  // Same user, so only the domain differs: the device envelope is filed under
  // the control key. Inserting it would store a device-scoped root as the
  // control root, and every control-domain decrypt would then reach for wraps
  // bound to a different domain's encryption context.
  const crossedDomains = new Map(prepared);
  crossedDomains.set("control", deviceCandidate);

  steps.length = 0;
  await expect(provisionPreparedHostedCryptoDomainRootsTx({
    prepared: crossedDomains,
    reason: "test.mismatched-candidate-domain",
    tx: recorder.prisma,
    userId: "member-test-crossed-domain",
  })).rejects.toThrow(/does not match the requested user\/domain/u);
  assert.deepEqual(steps, []);
  assert.equal(recorder.persistedEnvelopes.length, 0);
});

test("web runtime crypto context fails closed instead of provisioning missing worker roots", async () => {
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const encryptCalls: GcpKmsEncryptInput[] = [];
  const signCalls: GcpKmsAsymmetricSignInput[] = [];
  gcpKmsMock.client = createLocalKmsClient({
    encryptCalls,
    signCalls,
    signer: signer.privateKey,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });

  const { readHostedRuntimeCryptoContextForWorker } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const tx = createCapturingTransaction();

  await expect(readHostedRuntimeCryptoContextForWorker({
    prisma: tx.prisma,
    userId: "member-test-1",
  })).rejects.toThrow(/ingress domain root envelope is not available for decrypt/u);
  assert.equal(tx.persistedEnvelopes.length, 0);
  assert.equal(encryptCalls.length, 0);
  assert.equal(signCalls.length, 0);
});

test.each(["ingress", "runtime"] as const)(
  "web runtime crypto context rechecks active %s roots without provider calls",
  async (domain) => {
    const { tx, encryptCalls, signCalls, decryptMetrics } = await createHostedWebCryptoTransactionFixture();
    const { provisionActiveHostedDomainRootEnvelopeForUserOnly, readHostedRuntimeCryptoContextForWorker } =
      await import("../src/lib/hosted-crypto/domain-root-store");
    const userId = "member-context-active";
    for (const rootDomain of ["ingress", "runtime"] as const) {
      await provisionActiveHostedDomainRootEnvelopeForUserOnly({
        domain: rootDomain, prisma: tx.prisma, reason: "test.context", userId,
      });
    }
    encryptCalls.length = 0;
    signCalls.length = 0;
    const first = await readHostedRuntimeCryptoContextForWorker({ prisma: tx.prisma, userId });
    expect(await readHostedRuntimeCryptoContextForWorker({ prisma: tx.prisma, userId })).toEqual(first);
    tx.markEnvelopeInactive({ domain, userId });
    await expect(readHostedRuntimeCryptoContextForWorker({ prisma: tx.prisma, userId }))
      .rejects.toThrow(`${domain} domain root envelope is not available`);
    tx.markEnvelopeActive({ domain, userId });
    expect(await readHostedRuntimeCryptoContextForWorker({ prisma: tx.prisma, userId })).toEqual(first);
    await expect(readHostedRuntimeCryptoContextForWorker({ prisma: tx.prisma, userId: "member-context-other" }))
      .rejects.toThrow("ingress domain root envelope is not available");
    expect(encryptCalls).toHaveLength(0);
    expect(signCalls).toHaveLength(0);
    expect(decryptMetrics.calls).toHaveLength(0);
  },
);

test.each(["ingress", "runtime"] as const)(
  "web runtime crypto context rejects an invalid %s signature",
  async (domain) => {
    const { tx } = await createHostedWebCryptoTransactionFixture();
    const { provisionActiveHostedDomainRootEnvelopeForUserOnly, readHostedRuntimeCryptoContextForWorker } =
      await import("../src/lib/hosted-crypto/domain-root-store");
    const userId = "member-context-signature";
    for (const rootDomain of ["ingress", "runtime"] as const) {
      await provisionActiveHostedDomainRootEnvelopeForUserOnly({
        domain: rootDomain, prisma: tx.prisma, reason: "test.context", userId,
      });
    }
    const root = tx.persistedEnvelopes.find((envelope) => envelope.domain === domain)!;
    root.authoritySignature.signature = "AA==";
    await expect(readHostedRuntimeCryptoContextForWorker({ prisma: tx.prisma, userId }))
      .rejects.toThrow(/signature/iu);
  },
);

test("hosted web private-field encryption fails closed when control roots are missing", async () => {
  const { encryptCalls, signCalls, tx } = await createHostedWebCryptoTransactionFixture();

  await expect(encryptHostedWebNullableString({
    field: "hosted-member-identity.phone-number",
    memberId: "member-test-missing-control",
    prisma: tx.prisma,
    value: "redacted-phone-token",
  })).rejects.toThrow(/control domain root envelope is not available for decrypt/u);

  assert.equal(tx.persistedEnvelopes.length, 0);
  assert.equal(encryptCalls.length, 0);
  assert.equal(signCalls.length, 0);
});

test("hosted web private-field encryption uses already-provisioned control roots", async () => {
  const { encryptCalls, signCalls, tx } = await createHostedWebCryptoTransactionFixture();
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );

  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control",
    prisma: tx.prisma,
    reason: "test.provision",
    userId: "member-test-transaction",
  });
  assert.equal(tx.persistedEnvelopes.length, 1);
  assert.equal(encryptCalls.length, 1);
  assert.equal(signCalls.length, 1);

  const ciphertext = await encryptHostedWebNullableString({
    field: "hosted-member-identity.phone-number",
    memberId: "member-test-transaction",
    prisma: tx.prisma,
    value: "redacted-phone-token",
  });

  assert.equal(tx.persistedEnvelopes.length, 1);
  assert.equal(tx.persistedEnvelopes[0]?.domain, "control");
  assert.equal(tx.persistedEnvelopes[0]?.userId, "member-test-transaction");
  assert.equal(encryptCalls.length, 1);
  assert.equal(signCalls.length, 1);

  const openedPlaintexts = captureDecodedPlaintexts();
  await expect(decryptHostedWebNullableString({
    field: "hosted-member-identity.phone-number",
    memberId: "member-test-transaction",
    prisma: tx.prisma,
    value: ciphertext,
  })).resolves.toBe("redacted-phone-token");
  expect(openedPlaintexts).toHaveLength(1);
  expect(new Uint8Array(openedPlaintexts[0]!).every((byte) => byte === 0)).toBe(true);
  assert.equal(tx.persistedEnvelopes.length, 1);
});

test("runtime device-secret pages batch 32 distinct roots with bounded KMS unwraps", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const records: HostedConnectionRecord[] = [];

  for (let index = 0; index < 32; index += 1) {
    const connectionId = `dsc-runtime-${String(index + 1).padStart(2, "0")}`;
    const tokenVersion = index + 1;
    const userId = `member-runtime-${String(index + 1).padStart(2, "0")}`;
    await provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain: "device",
      prisma: tx.prisma,
      reason: "test.runtime-device-secret-page",
      userId,
    });
    const externalAccountIdEncrypted = await encryptHostedConnectionSecret({
      connectionId,
      provider: "junction",
      prisma: tx.prisma,
      purpose: "device-sync-external-account-id",
      userId,
      value: `junction-external-${index + 1}`,
    });
    const accessTokenEncrypted = await encryptHostedConnectionSecret({
      connectionId,
      provider: "junction",
      prisma: tx.prisma,
      purpose: "device-sync-access-token",
      tokenVersion,
      userId,
      value: `junction-access-${index + 1}`,
    });
    const refreshTokenEncrypted = await encryptHostedConnectionSecret({
      connectionId,
      provider: "junction",
      prisma: tx.prisma,
      purpose: "device-sync-refresh-token",
      tokenVersion,
      userId,
      value: `junction-refresh-${index + 1}`,
    });
    records.push(createHostedRuntimeDeviceSecretRecord({
      accessTokenEncrypted,
      connectionId,
      externalAccountIdEncrypted,
      refreshTokenEncrypted,
      tokenVersion,
      userId,
    }));
  }

  const rootKeyIds = new Set(records.flatMap((record) => [
    record.externalAccountIdEncrypted,
    record.accessTokenEncrypted,
    record.refreshTokenEncrypted,
  ]).map((ciphertext) =>
    parseSerializedHostedSecureBoxEnvelope(ciphertext!).rootKeyId
  ));
  expect(rootKeyIds.size).toBe(32);

  const envelopeFindMany = createBatchEnvelopeFindMany(tx);
  const prisma = Object.assign(tx.prisma, {
    hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
  });
  const openedPlaintexts = captureDecodedPlaintexts();
  resetLocalKmsDecryptMetrics(decryptMetrics, { yieldBeforeReturn: true });

  const material = await readHostedRuntimeConnectionSecretMaterial({
    prisma,
    records,
    tokenConnectionIds: new Set(records.map((record) => record.id)),
  });

  expect(material.size).toBe(32);
  records.forEach((record, index) => {
    expect(material.get(record.id)).toEqual({
      externalAccountId: `junction-external-${index + 1}`,
      tokenBundle: {
        accessToken: `junction-access-${index + 1}`,
        accessTokenExpiresAt: "2026-08-12T00:00:00.000Z",
        keyVersion: "hosted-device-secure-box:v1",
        refreshToken: `junction-refresh-${index + 1}`,
        tokenVersion: index + 1,
      },
    });
  });
  expect(envelopeFindMany).toHaveBeenCalledTimes(1);
  expect(decryptMetrics.calls).toHaveLength(32);
  expect(decryptMetrics.maxConcurrent).toBeGreaterThanOrEqual(1);
  expect(decryptMetrics.maxConcurrent).toBeLessThanOrEqual(4);
  expect(decryptMetrics.returnedPlaintexts.every((plaintext) =>
    plaintext.every((byte) => byte === 0)
  )).toBe(true);
  expect(openedPlaintexts).toHaveLength(96);
  expect(openedPlaintexts.every((plaintext) =>
    new Uint8Array(plaintext).every((byte) => byte === 0)
  )).toBe(true);

  const openedPlaintextCountBeforeMismatch = openedPlaintexts.length;
  resetLocalKmsDecryptMetrics(decryptMetrics, { yieldBeforeReturn: true });
  await expect(readHostedRuntimeConnectionSecretMaterial({
    prisma,
    records: [
      { ...records[0]!, provider: "junction-mismatch" },
      ...records.slice(1),
    ],
    tokenConnectionIds: new Set(records.map((record) => record.id)),
  })).rejects.toThrow();
  expect(decryptMetrics.activeCount).toBe(0);
  expect(decryptMetrics.maxConcurrent).toBeLessThanOrEqual(4);
  expect(decryptMetrics.returnedPlaintexts.every((plaintext) =>
    plaintext.every((byte) => byte === 0)
  )).toBe(true);
  expect(openedPlaintexts.slice(openedPlaintextCountBeforeMismatch).every((plaintext) =>
    new Uint8Array(plaintext).every((byte) => byte === 0)
  )).toBe(true);

  resetLocalKmsDecryptMetrics(decryptMetrics, { yieldBeforeReturn: true });
  await expect(readHostedRuntimeConnectionSecretMaterial({
    prisma,
    records: [{ ...records[0]!, accessTokenEncrypted: null }],
    tokenConnectionIds: new Set([records[0]!.id]),
  })).rejects.toThrow(/missing its access token/u);
  expect(envelopeFindMany).toHaveBeenCalledTimes(2);
  expect(decryptMetrics.calls).toHaveLength(0);
});

test("K=32 private-field batches use one envelope query with at most four concurrent KMS unwraps", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const memberIds = Array.from({ length: 32 }, (_, index) => `member-batch-${index + 1}`);
  const records = await createBatchPrivateFieldRecords({ memberIds, tx });
  const envelopeFindMany = createBatchEnvelopeFindMany(tx);
  const emailFindMany = vi.fn().mockResolvedValue(records.emailRecords);
  const prisma = Object.assign(tx.prisma, {
    hostedMemberEmailAuthorization: { findMany: emailFindMany },
    hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
  });

  const openedPlaintexts = captureDecodedPlaintexts();
  resetLocalKmsDecryptMetrics(decryptMetrics, { yieldBeforeReturn: true });
  await expect(readHostedMemberVerifiedEmailSnapshots({
    memberIds: [...memberIds, memberIds[0]!],
    prisma,
  })).resolves.toEqual(memberIds.map((memberId, index) => ({
    memberId,
    verifiedEmail: {
      address: `member-${index + 1}@example.test`,
      lookupKey: `email-lookup-${index + 1}`,
      verifiedAt: new Date("2026-07-15T12:00:00.000Z"),
    },
  })));
  expect(emailFindMany).toHaveBeenCalledTimes(1);
  expect(envelopeFindMany).toHaveBeenCalledTimes(1);
  expect(decryptMetrics.calls).toHaveLength(memberIds.length);
  expect(decryptMetrics.maxConcurrent).toBeGreaterThanOrEqual(1);
  expect(decryptMetrics.maxConcurrent).toBeLessThanOrEqual(4);
  expect(decryptMetrics.returnedPlaintexts.every((plaintext) =>
    plaintext.every((byte) => byte === 0)
  )).toBe(true);
  expect(openedPlaintexts).toHaveLength(memberIds.length);
  expect(openedPlaintexts.every((plaintext) =>
    new Uint8Array(plaintext).every((byte) => byte === 0)
  )).toBe(true);
});

test("more than fifteen stored mailbox payloads use one envelope query with at most four concurrent KMS unwraps", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const occurredAt = new Date("2026-08-26T12:00:00.000Z").toISOString();
  const entries = [] as Array<{
    dedupeKey: string;
    kind: string;
    lane: string;
    laneSeq: bigint;
    mailboxItemId: string;
    occurredAt: string;
    payloadInlineCiphertext: string;
    payloadSchema: string;
    userId: string;
  }>;
  const expected = [] as Array<{ index: number }>;

  for (let index = 0; index < 16; index += 1) {
    const userId = `member-mailbox-batch-${index + 1}`;
    const mailboxItemId = `mailbox-item-batch-${index + 1}`;
    const dedupeKey = `mailbox-dedupe-batch-${index + 1}`;
    const laneSeq = BigInt(index + 1);
    const payload = { index };
    await provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain: "ingress",
      prisma: tx.prisma,
      reason: "test.mailbox-batch-provision",
      userId,
    });
    const payloadInlineCiphertext = await encryptHostedMailboxPayloadString({
      dedupeKey,
      itemId: mailboxItemId,
      kind: "conversation.message",
      lane: "conversation",
      laneSeq,
      occurredAt,
      payloadSchema: HOSTED_MAILBOX_ITEM_PAYLOAD_SCHEMA,
      payloadStorage: "inline",
      prisma: tx.prisma,
      userId,
      value: JSON.stringify(payload),
    });
    if (!payloadInlineCiphertext) {
      throw new Error("Expected hosted mailbox payload ciphertext.");
    }
    entries.push({
      dedupeKey,
      kind: "conversation.message",
      lane: "conversation",
      laneSeq,
      mailboxItemId,
      occurredAt,
      payloadInlineCiphertext,
      payloadSchema: HOSTED_MAILBOX_ITEM_PAYLOAD_SCHEMA,
      userId,
    });
    expected.push(payload);
  }

  const envelopeFindMany = createBatchEnvelopeFindMany(tx);
  const prisma = Object.assign(tx.prisma, {
    hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
  });
  // Model a cold Web crypto owner after fixture sealing warmed ingress roots.
  // This test still proves the batch provider concurrency bound on cache misses.
  assert.ok(gcpKmsMock.client);
  gcpKmsMock.client = { ...gcpKmsMock.client };
  resetLocalKmsDecryptMetrics(decryptMetrics, { yieldBeforeReturn: true });

  await expect(decodeHostedMailboxStoredPayloads({
    entries,
    prisma,
  })).resolves.toEqual(expected);
  expect(envelopeFindMany).toHaveBeenCalledOnce();
  expect(envelopeFindMany.mock.calls[0]?.[0]?.where?.OR).toHaveLength(16);
  expect(decryptMetrics.calls).toHaveLength(16);
  expect(decryptMetrics.maxConcurrent).toBeGreaterThanOrEqual(1);
  expect(decryptMetrics.maxConcurrent).toBeLessThanOrEqual(4);
  expect(decryptMetrics.returnedPlaintexts.every((plaintext) =>
    plaintext.every((byte) => byte === 0)
  )).toBe(true);
});

test("prepared max-cardinality secure-box batches do no metadata or KMS work while opening", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const memberIds = Array.from(
    { length: 7 },
    (_, index) => `member-prepared-batch-${index + 1}`,
  );
  const records = await createBatchPrivateFieldRecords({ memberIds, tx });
  const envelopeFindMany = createBatchEnvelopeFindMany(tx);
  const prisma = Object.assign(tx.prisma, {
    hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
  });
  const entries = records.identityRecords.map((record) => ({
    aad: {
      field: "hosted-member-identity.phone-number",
      purpose: "hosted-member-private-field",
      rowId: record.memberId,
      table: "hosted_member",
    },
    scope: "hosted-member-private-field:hosted-member-identity.phone-number",
    userId: record.memberId,
    value: record.phoneNumberEncrypted,
  }));
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );
  const { unwrapHostedDomainRootForWeb } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );

  resetLocalKmsDecryptMetrics(decryptMetrics, { yieldBeforeReturn: true });
  await runWithHostedDomainRootUnwrapCache(async () => {
    await prewarmHostedUserSecureBoxStrings({
      entries,
      lane: "hosted-member-private-field",
      prisma,
    });

    expect(envelopeFindMany).toHaveBeenCalledOnce();
    expect(envelopeFindMany.mock.calls[0]?.[0]?.where?.OR).toHaveLength(7);
    expect(decryptMetrics.calls).toHaveLength(7);
    expect(decryptMetrics.maxConcurrent).toBeGreaterThan(1);
    expect(decryptMetrics.maxConcurrent).toBeLessThanOrEqual(4);

    const metadataQueriesAfterPrepare = envelopeFindMany.mock.calls.length;
    const kmsCallsAfterPrepare = decryptMetrics.calls.length;
    await expect(openHostedUserSecureBoxStringsWithPreparedRoots({
      entries,
      lane: "hosted-member-private-field",
    })).resolves.toEqual(
      memberIds.map((_, index) =>
        `+12125550${String(index + 1).padStart(3, "0")}`
      ),
    );
    expect(envelopeFindMany).toHaveBeenCalledTimes(
      metadataQueriesAfterPrepare,
    );
    expect(decryptMetrics.calls).toHaveLength(kmsCallsAfterPrepare);

    const activeRoot = await unwrapHostedDomainRootForWeb({
      domain: "control",
      prisma,
      userId: memberIds[0]!,
    });
    activeRoot.rootKey.fill(0);
    expect(decryptMetrics.calls).toHaveLength(kmsCallsAfterPrepare);
  });
  await Promise.resolve();

  expect(decryptMetrics.returnedPlaintexts.every((plaintext) =>
    plaintext.every((byte) => byte === 0)
  )).toBe(true);
});

test("prepared root reads fail closed for missing and mismatched cache bindings without external work", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const {
    HostedDomainRootPreparationRequiredError,
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    readPreparedHostedDomainRootsForWebByRootKeyIds,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const {
    getHostedDomainRootUnwrapCache,
    runWithHostedDomainRootUnwrapCache,
  } = await import("../src/lib/hosted-crypto/domain-root-unwrap-cache");

  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "ingress",
    prisma: tx.prisma,
    reason: "test.prepared-binding",
    userId: "member-prepared-binding-owner",
  });
  const envelope = tx.persistedEnvelopes[0];
  assert.ok(envelope);
  const envelopeFindMany = vi.spyOn(
    tx.prisma.hostedUserCryptoEnvelope,
    "findMany",
  );
  envelopeFindMany.mockClear();
  resetLocalKmsDecryptMetrics(decryptMetrics);

  const missingReference = {
    domain: "ingress" as const,
    rootKeyId: "udrk:prepared-missing",
    userId: "member-prepared-missing",
  };
  await runWithHostedDomainRootUnwrapCache(async () => {
    await expect(readPreparedHostedDomainRootsForWebByRootKeyIds({
      references: [missingReference],
    })).rejects.toMatchObject({
      name: HostedDomainRootPreparationRequiredError.name,
      reference: missingReference,
    });
  });

  const mismatchedRootKey = new Uint8Array(32).fill(19);
  const mismatchedReference = {
    domain: "ingress" as const,
    rootKeyId: envelope.rootKeyId,
    userId: "member-prepared-binding-request",
  };
  await runWithHostedDomainRootUnwrapCache(async () => {
    const cache = getHostedDomainRootUnwrapCache();
    assert.ok(cache);
    cache.set(
      createHostedDomainRootReferenceCacheKey(mismatchedReference),
      Promise.resolve({ envelope, rootKey: mismatchedRootKey }),
    );

    await expect(readPreparedHostedDomainRootsForWebByRootKeyIds({
      references: [mismatchedReference],
    })).rejects.toThrow(
      "Prepared hosted domain root does not match its requested reference.",
    );
    expect(mismatchedRootKey.every((byte) => byte === 19)).toBe(true);
  });
  await Promise.resolve();

  expect(envelopeFindMany).not.toHaveBeenCalled();
  expect(decryptMetrics.calls).toHaveLength(0);
  expect(mismatchedRootKey.every((byte) => byte === 0)).toBe(true);
});

test("prepared root reads drain mixed cached failures and zeroize every successful copy", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const {
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    readPreparedHostedDomainRootsForWebByRootKeyIds,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const {
    getHostedDomainRootUnwrapCache,
    runWithHostedDomainRootUnwrapCache,
  } = await import("../src/lib/hosted-crypto/domain-root-unwrap-cache");

  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "ingress",
    prisma: tx.prisma,
    reason: "test.prepared-mixed-failure",
    userId: "member-prepared-mixed-success",
  });
  const successEnvelope = tx.persistedEnvelopes[0];
  assert.ok(successEnvelope);
  const envelopeFindMany = vi.spyOn(
    tx.prisma.hostedUserCryptoEnvelope,
    "findMany",
  );
  envelopeFindMany.mockClear();
  resetLocalKmsDecryptMetrics(decryptMetrics);

  const firstReference = {
    domain: "ingress" as const,
    rootKeyId: "udrk:prepared-first-failure",
    userId: "member-prepared-mixed-first",
  };
  const successReference = {
    domain: "ingress" as const,
    rootKeyId: successEnvelope.rootKeyId,
    userId: successEnvelope.userId,
  };
  const laterReference = {
    domain: "ingress" as const,
    rootKeyId: "udrk:prepared-later-failure",
    userId: "member-prepared-mixed-later",
  };
  const firstFailure = new Error("Prepared first cached failure.");
  const laterFailure = new Error("Prepared later cached failure.");
  const successMaster = new Uint8Array(32).fill(23);
  const successDeferred = createDeferredValue<{
    envelope: HostedDomainRootKeyEnvelopeV1;
    rootKey: Uint8Array;
  }>();
  const zeroizedBuffers: Uint8Array[] = [];
  const originalFill = Uint8Array.prototype.fill;
  const fillSpy = vi.spyOn(Uint8Array.prototype, "fill").mockImplementation(
    function (
      this: Uint8Array,
      value: number,
      start?: number,
      end?: number,
    ): Uint8Array {
      if (value === 0) {
        zeroizedBuffers.push(this);
      }
      return originalFill.call(this, value, start, end);
    },
  );

  try {
    let readSettled = false;
    await runWithHostedDomainRootUnwrapCache(async () => {
      const cache = getHostedDomainRootUnwrapCache();
      assert.ok(cache);
      const firstRejected = Promise.reject(firstFailure);
      const laterRejected = Promise.reject(laterFailure);
      void firstRejected.catch(() => undefined);
      void laterRejected.catch(() => undefined);
      cache.set(
        createHostedDomainRootReferenceCacheKey(firstReference),
        firstRejected,
      );
      cache.set(
        createHostedDomainRootReferenceCacheKey(successReference),
        successDeferred.promise,
      );
      cache.set(
        createHostedDomainRootReferenceCacheKey(laterReference),
        laterRejected,
      );

      const read = readPreparedHostedDomainRootsForWebByRootKeyIds({
        references: [firstReference, successReference, laterReference],
      });
      void read.then(
        () => {
          readSettled = true;
        },
        () => {
          readSettled = true;
        },
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(readSettled).toBe(false);

      successDeferred.resolve({
        envelope: successEnvelope,
        rootKey: successMaster,
      });
      await expect(read).rejects.toBe(firstFailure);
      expect(readSettled).toBe(true);
      expect(successMaster.every((byte) => byte === 23)).toBe(true);
      expect(zeroizedBuffers.some((candidate) =>
        candidate !== successMaster
        && candidate.length === successMaster.length
        && candidate.every((byte) => byte === 0)
      )).toBe(true);
    });
    await Promise.resolve();

    expect(envelopeFindMany).not.toHaveBeenCalled();
    expect(decryptMetrics.calls).toHaveLength(0);
    expect(successMaster.every((byte) => byte === 0)).toBe(true);
  } finally {
    fillSpy.mockRestore();
  }
});

test("batch private-field decrypt deduplicates roots and fails closed on missing envelopes", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const memberIds = ["member-batch-present", "member-batch-missing"];
  const records = await createBatchPrivateFieldRecords({ memberIds, tx });
  const envelopeFindMany = createBatchEnvelopeFindMany(tx);
  const prisma = Object.assign(tx.prisma, {
    hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
  });
  const first = records.identityRecords[0]!;
  const second = records.identityRecords[1]!;

  resetLocalKmsDecryptMetrics(decryptMetrics, { yieldBeforeReturn: true });
  await expect(decryptHostedWebNullableStrings({
    field: "hosted-member-identity.phone-number",
    prisma,
    values: [
      { memberId: first.memberId, value: first.phoneNumberEncrypted },
      { memberId: first.memberId, value: first.phoneNumberEncrypted },
    ],
  })).resolves.toEqual(["+12125550001", "+12125550001"]);
  expect(envelopeFindMany).toHaveBeenCalledTimes(1);
  expect(envelopeFindMany.mock.calls[0]?.[0]?.where?.OR).toHaveLength(1);
  expect(decryptMetrics.calls).toHaveLength(1);

  envelopeFindMany.mockImplementationOnce(async () =>
    buildBatchEnvelopeRows(tx).filter((row) => row.userId !== second.memberId)
  );
  resetLocalKmsDecryptMetrics(decryptMetrics, { yieldBeforeReturn: true });
  const missingEnvelopeError = await decryptHostedWebNullableStrings({
    field: "hosted-member-identity.phone-number",
    prisma,
    values: records.identityRecords.map((record) => ({
      memberId: record.memberId,
      value: record.phoneNumberEncrypted,
    })),
  }).then(() => null, (error: unknown) => error);
  expect(missingEnvelopeError).toBeInstanceOf(Error);
  expect((missingEnvelopeError as Error).message)
    .toMatch(/domain root envelope is not available/u);
  expect(decryptMetrics.calls).toHaveLength(0);

  const [firstEnvelope, secondEnvelope] = tx.persistedEnvelopes;
  assert.ok(firstEnvelope);
  assert.ok(secondEnvelope);
  envelopeFindMany.mockImplementationOnce(async () =>
    buildBatchEnvelopeRows(tx).map((row) =>
      row.userId === second.memberId
        ? { ...row, signedEnvelopeJson: firstEnvelope }
        : row
    )
  );
  resetLocalKmsDecryptMetrics(decryptMetrics, { yieldBeforeReturn: true });
  await expect(decryptHostedWebNullableStrings({
    field: "hosted-member-identity.phone-number",
    prisma,
    values: records.identityRecords.map((record) => ({
      memberId: record.memberId,
      value: record.phoneNumberEncrypted,
    })),
  })).rejects.toThrow(/row does not match requested user\/domain/u);
  expect(decryptMetrics.calls).toHaveLength(0);
});

test("assistant notification state keeps private-field envelope reads serial on a transaction client", async () => {
  const { tx } = await createHostedWebCryptoTransactionFixture();
  const memberId = "member-notification-transaction";
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control",
    prisma: tx.prisma,
    reason: "test.notification-transaction",
    userId: memberId,
  });
  const identity = await buildHostedMemberIdentityPrivateColumns({
    memberId,
    phoneNumber: "+12125550123",
    prisma: tx.prisma,

    signupPhoneNumber: null,
  });
  const routing = await buildHostedMemberRoutingPrivateColumns({
    linqChatId: "linq-chat-notification-transaction",
    linqRecipientPhone: "+12125550123",
    memberId,
    pendingLinqChatId: null,
    pendingLinqParticipantContact: null,
    pendingLinqRecipientPhone: null,
    prisma: tx.prisma,
    telegramThreadId: "telegram-thread-notification-transaction",
    telegramUserId: "telegram-user-notification-transaction",
  });
  const envelopeFindMany = createBatchEnvelopeFindMany(tx);
  const queryGuard = createSingleTransactionQueryGuard();
  const baseQueryRaw = tx.prisma.$queryRaw.bind(tx.prisma);
  const prisma = Object.assign(tx.prisma, {
    $queryRaw: (...args: Parameters<Prisma.TransactionClient["$queryRaw"]>) =>
      queryGuard.run(() => baseQueryRaw(...args)),
    hostedMember: {
      findUnique: () => queryGuard.run(async () => ({
        identity: {
          memberId,
          phoneLookupKey: "phone-lookup-notification-transaction",
          phoneNumberEncrypted: identity.phoneNumberEncrypted,
        },
        routing: {
          ...routing,
          linqChatLookupKey: "linq-chat-lookup-notification-transaction",
          linqHomeLineAssignedAt: new Date("2026-07-28T12:00:00.000Z"),
          linqParticipantContactKind: "phone",
          linqParticipantContactLookupKey: "phone-lookup-notification-transaction",
          linqRecipientPhoneLookupKey: "phone-lookup-notification-transaction",
          memberId,
          pendingLinqChatLookupKey: null,
          pendingLinqParticipantContactKind: null,
          pendingLinqParticipantContactLookupKey: null,
          pendingLinqParticipantContactObservedAt: null,
          pendingLinqRecipientPhoneLookupKey: null,
          replyAliasLookupKey: null,
          telegramUserLookupKey: "telegram-user-lookup-notification-transaction",
        },
      })),
    },
    hostedUserCryptoEnvelope: {
      findMany: (input: Parameters<typeof envelopeFindMany>[0]) =>
        queryGuard.run(() => envelopeFindMany(input)),
    },
  });

  await expect(readHostedMemberAssistantNotificationState({
    memberId,
    prisma,
  })).resolves.toMatchObject({
    identity: {
      phoneNumber: "+12125550123",
    },
    routing: {
      linqChatId: "linq-chat-notification-transaction",
      telegramThreadId: "telegram-thread-notification-transaction",
      telegramUserId: "telegram-user-notification-transaction",
    },
  });
  expect(queryGuard.peak()).toBe(1);
  expect(envelopeFindMany).toHaveBeenCalledOnce();
});

test("batch private-field decrypt zeroizes successful roots when a bounded KMS chunk fails", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const memberIds = Array.from({ length: 5 }, (_, index) => `member-batch-failure-${index + 1}`);
  const records = await createBatchPrivateFieldRecords({ memberIds, tx });
  const envelopeFindMany = createBatchEnvelopeFindMany(tx);
  const prisma = Object.assign(tx.prisma, {
    hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
  });

  resetLocalKmsDecryptMetrics(decryptMetrics, {
    failAtCall: 2,
    yieldBeforeReturn: true,
  });
  await expect(decryptHostedWebNullableStrings({
    field: "hosted-member-identity.phone-number",
    prisma,
    values: records.identityRecords.map((record) => ({
      memberId: record.memberId,
      value: record.phoneNumberEncrypted,
    })),
  })).rejects.toThrow("Test KMS decrypt failure.");
  expect(envelopeFindMany).toHaveBeenCalledTimes(1);
  expect(decryptMetrics.calls).toHaveLength(4);
  expect(decryptMetrics.maxConcurrent).toBeGreaterThanOrEqual(1);
  expect(decryptMetrics.maxConcurrent).toBeLessThanOrEqual(4);
  expect(decryptMetrics.returnedPlaintexts).toHaveLength(3);
  expect(decryptMetrics.returnedPlaintexts.every((plaintext) =>
    plaintext.every((byte) => byte === 0)
  )).toBe(true);
});

test("Linq authority batch preflight retains failure for its authoritative repeat", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const [record] = (await createBatchPrivateFieldRecords({
    memberIds: ["member-batch-retained-failure"],
    tx,
  })).identityRecords;
  if (!record) {
    throw new Error("Expected one private-field fixture.");
  }
  const envelopeFindMany = createBatchEnvelopeFindMany(tx);
  const prisma = Object.assign(tx.prisma, {
    hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
  });
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );
  const decrypt = () => decryptHostedWebNullableFields({
    entries: [{
      field: "hosted-member-identity.phone-number",
      memberId: record.memberId,
      value: record.phoneNumberEncrypted,
    }],
    prisma,
    retainFailureInScopedCache: true,
  });

  resetLocalKmsDecryptMetrics(decryptMetrics, { failAtCall: 1 });
  await runWithHostedDomainRootUnwrapCache(async () => {
    await expect(decrypt()).rejects.toThrow("Test KMS decrypt failure.");
    const callsBeforeAuthoritativeRepeat = decryptMetrics.calls.length;
    await expect(decrypt()).rejects.toThrow("Test KMS decrypt failure.");
    expect(decryptMetrics.calls).toHaveLength(callsBeforeAuthoritativeRepeat);
  });

  expect(envelopeFindMany).toHaveBeenCalledTimes(1);
  expect(decryptMetrics.calls).toHaveLength(1);
});

test("Linq authority batch retains an envelope query failure only for the current request", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const records = (await createBatchPrivateFieldRecords({
    memberIds: [
      "member-batch-retained-query-failure-1",
      "member-batch-retained-query-failure-2",
    ],
    tx,
  })).identityRecords;
  const first = records[0];
  const second = records[1];
  if (!first || !second) {
    throw new Error("Expected two private-field fixtures.");
  }
  const healthyFindMany = createBatchEnvelopeFindMany(tx);
  const metadataError = new Error("Envelope metadata read failed.");
  const envelopeFindMany = vi.fn(async (input: Parameters<typeof healthyFindMany>[0]) =>
    healthyFindMany(input)
  );
  envelopeFindMany.mockRejectedValueOnce(metadataError);
  const prisma = Object.assign(tx.prisma, {
    hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
  });
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );
  const decrypt = (selectedRecords = records) => decryptHostedWebNullableFields({
    entries: selectedRecords.map((record) => ({
      field: "hosted-member-identity.phone-number",
      memberId: record.memberId,
      value: record.phoneNumberEncrypted,
    })),
    prisma,
    retainFailureInScopedCache: true,
  });

  resetLocalKmsDecryptMetrics(decryptMetrics);
  await runWithHostedDomainRootUnwrapCache(async () => {
    await expect(decrypt()).rejects.toBe(metadataError);
    await expect(decrypt([first])).rejects.toBe(metadataError);
    await expect(decrypt([second])).rejects.toBe(metadataError);
  });
  expect(envelopeFindMany).toHaveBeenCalledTimes(1);
  expect(decryptMetrics.calls).toHaveLength(0);

  await runWithHostedDomainRootUnwrapCache(async () => {
    await expect(decrypt()).resolves.toHaveLength(2);
  });
  expect(envelopeFindMany).toHaveBeenCalledTimes(2);
  expect(decryptMetrics.calls).toHaveLength(2);
});

test("batch metadata query failures are retryable in the same cache scope without opt-in", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const [record] = (await createBatchPrivateFieldRecords({
    memberIds: ["member-batch-query-failure-no-retain"],
    tx,
  })).identityRecords;
  if (!record) {
    throw new Error("Expected one private-field fixture.");
  }
  const healthyFindMany = createBatchEnvelopeFindMany(tx);
  const metadataError = new Error("Transient envelope metadata read failed.");
  const envelopeFindMany = vi.fn(async (input: Parameters<typeof healthyFindMany>[0]) =>
    healthyFindMany(input)
  );
  envelopeFindMany.mockRejectedValueOnce(metadataError);
  const prisma = Object.assign(tx.prisma, {
    hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
  });
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );
  const decrypt = () => decryptHostedWebNullableFields({
    entries: [{
      field: "hosted-member-identity.phone-number",
      memberId: record.memberId,
      value: record.phoneNumberEncrypted,
    }],
    prisma,
  });

  resetLocalKmsDecryptMetrics(decryptMetrics);
  await runWithHostedDomainRootUnwrapCache(async () => {
    await expect(decrypt()).rejects.toBe(metadataError);
    await expect(decrypt()).resolves.toHaveLength(1);
  });
  expect(envelopeFindMany).toHaveBeenCalledTimes(2);
  expect(decryptMetrics.calls).toHaveLength(1);
});

test("fresh provisioning writes nothing when the signer and configured authority PEM differ", async () => {
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import("../src/lib/hosted-crypto/domain-root-store");
  const signer = await generateAuthoritySigningKeyPair();
  const configured = await generateAuthoritySigningKeyPair();
  const recipient = await generateKemKeyPair();
  const tx = createCapturingTransaction();
  const write = vi.spyOn(tx.prisma, "$executeRaw");
  const signCalls: GcpKmsAsymmetricSignInput[] = [];
  gcpKmsMock.client = createLocalKmsClient({ encryptCalls: [], signCalls, signer: signer.privateKey });
  stubHostedCryptoEnv({ cloudflarePublicJwk: recipient.publicJwk, signerPublicKeyPem: configured.publicKeyPem });
  await expect(provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control", prisma: tx.prisma, userId: "member-signing-check",
  })).rejects.toThrow(/signature verification failed/);
  expect(signCalls).toHaveLength(1);
  expect(write).not.toHaveBeenCalled();
  expect(tx.persistedEnvelopes).toHaveLength(0);
});

test("authority rotation verifies roots signed with the previous ML-DSA key, re-signs by CAS and audits only committed changes", async () => {
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly, resignHostedDomainRootEnvelopesBatch } =
    await import("../src/lib/hosted-crypto/domain-root-store");
  const previous = await generateAuthoritySigningKeyPair();
  const recipient = await generateKemKeyPair();
  const signCalls: GcpKmsAsymmetricSignInput[] = [];
  const tx = createCapturingTransaction();
  const userId = "member-authority-rollover";
  const provision = () => provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control", prisma: tx.prisma, reason: "authority rollover", userId,
  });
  gcpKmsMock.client = createLocalKmsClient({ encryptCalls: [], signCalls, signer: previous.privateKey });
  stubHostedCryptoEnv({ cloudflarePublicJwk: recipient.publicJwk, signerPublicKeyPem: previous.publicKeyPem });
  await provision();
  const [old] = tx.persistedEnvelopes;
  assert.ok(old);
  expect(old.authoritySignature.alg).toBe("GCP-KMS-ML-DSA-65");

  const keys = await crypto.subtle.generateKey("ML-DSA-65", true, ["sign", "verify"]);
  assert.ok("privateKey" in keys);
  const pem = toSpkiPem(await crypto.subtle.exportKey("spki", keys.publicKey));
  const active = AUTHORITY_KEY_VERSION.replace(/1$/, "2");
  stubHostedCryptoEnv({ authorityKeyVersionName: active, cloudflarePublicJwk: recipient.publicJwk, signerPublicKeyPem: pem });
  vi.stubEnv("HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON_2", JSON.stringify({
    [AUTHORITY_KEY_VERSION]: { status: "verify_only", publicKeyPem: previous.publicKeyPem },
  }));
  gcpKmsMock.client = createLocalKmsClient({ encryptCalls: [], signCalls, signer: keys.privateKey });
  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "device", prisma: tx.prisma, reason: "authority rollover", userId,
  });
  const fresh = tx.persistedEnvelopes[1]!;
  expect(fresh.authoritySignature.alg).toBe("GCP-KMS-ML-DSA-65");
  await expect(verifyHostedDomainRootEnvelopeSignatureWithPublicKey({ envelope: fresh, publicKeyPem: pem })).resolves.toBe(true);

  const row = { id: "batch-02", userId, domain: old.domain, rootKeyId: old.rootKeyId, status: "active",
    updatedAt: "2026-10-12 13:06:00.214000", signedEnvelopeJson: old };
  const select = vi.spyOn(tx.prisma, "$queryRaw").mockResolvedValue([row]);
  const write = vi.spyOn(tx.prisma, "$executeRaw").mockResolvedValue(1);
  const transaction = vi.fn(async <T>(fn: (client: Prisma.TransactionClient) => Promise<T>) => {
    // The new signature already exists before this transaction starts.
    expect(signCalls.at(-1)?.mode).toBe("raw-data");
    const count = signCalls.length;
    try { return await fn(tx.prisma); } finally { expect(signCalls).toHaveLength(count); }
  });
  const prisma = Object.assign(tx.prisma, { $transaction: transaction });
  const batch = () => resignHostedDomainRootEnvelopesBatch({ afterId: "batch-01", limit: 1, prisma });
  await expect(resignHostedDomainRootEnvelopesBatch({ limit: 101, prisma })).rejects.toThrow(/limit/);
  expect(select).not.toHaveBeenCalled();
  await expect(batch()).resolves.toEqual({ resigned: 1, conflicts: 0, nextCursor: row.id });
  const [template, ...values] = select.mock.calls[0]!;
  assert.ok(!("sql" in template));
  const selection = Prisma.sql(template, ...values);
  expect(selection.text.replace(/\s+/gu, " ")).toContain(
    "WHERE status IN ('active', 'decrypt_only') AND id > $1 ORDER BY id ASC LIMIT $2",
  );
  expect(selection.values).toEqual(["batch-01", 1]);
  expect(String(select.mock.calls[1]![0])).toMatch(/SELECT id FROM hosted_member WHERE id = .* FOR KEY SHARE/);
  expect(select.mock.calls[1]!.slice(1)).toEqual([userId]);
  expect(transaction.mock.invocationCallOrder[0]).toBeLessThan(select.mock.invocationCallOrder[1]!);
  expect(select.mock.invocationCallOrder[1]).toBeLessThan(write.mock.invocationCallOrder[0]!);
  const update = write.mock.calls[0]!;
  expect(String(update[0])).toContain("AND status IN ('active', 'decrypt_only')");
  expect(update.slice(2)).toEqual([row.id, row.updatedAt, JSON.stringify(old)]);
  const signed = { ...old, authoritySignature: JSON.parse(String(update[1])) };
  expect(getHostedDomainRootEnvelopeBody(signed)).toEqual(getHostedDomainRootEnvelopeBody(old));
  await expect(verifyHostedDomainRootEnvelopeSignatureWithPublicKey({ envelope: signed, publicKeyPem: pem })).resolves.toBe(true);
  expect(String(write.mock.calls[1]![0])).toContain("INSERT INTO hosted_user_crypto_audit");

  write.mockClear().mockResolvedValueOnce(0);
  await expect(batch()).resolves.toEqual({ resigned: 0, conflicts: 1, nextCursor: row.id });
  expect(write).toHaveBeenCalledTimes(1);
  select.mockResolvedValue([{ ...row, signedEnvelopeJson: { ...old, generation: old.generation + 1 } }]);
  const beforeFailure = signCalls.length;
  await expect(batch()).rejects.toThrow(/signature verification failed/);
  expect(signCalls).toHaveLength(beforeFailure);
  expect(transaction).toHaveBeenCalledTimes(2);
  select.mockResolvedValue([{ ...row, signedEnvelopeJson: { ...old, unsignedExtension: true } }]);
  await expect(batch()).rejects.toThrow(/differs from its verified signing payload/);
  expect(signCalls).toHaveLength(beforeFailure);
  select.mockResolvedValue([{ ...row, signedEnvelopeJson: signed }]);
  await expect(resignHostedDomainRootEnvelopesBatch({ limit: 8, prisma })).resolves.toEqual({
    resigned: 0, conflicts: 0, nextCursor: row.id,
  });
  expect(signCalls).toHaveLength(beforeFailure);
  expect(transaction).toHaveBeenCalledTimes(2);
  select.mockResolvedValue([]);
  await expect(resignHostedDomainRootEnvelopesBatch({ afterId: row.id, prisma })).resolves.toEqual({
    resigned: 0, conflicts: 0, nextCursor: null,
  });
});

test.each(["ingress", "runtime"] as const)("rotates the active %s root and keeps its prior generation decryptable", async (domain) => {
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly, rotateHostedDomainRootsToActiveRecipientBatch, unwrapHostedDomainRootForWebByRootKeyId } =
    await import("../src/lib/hosted-crypto/domain-root-store");
  const signer = await generateAuthoritySigningKeyPair();
  const previous = generateKeyPairSync("ml-kem-768");
  const active = generateKeyPairSync("ml-kem-768");
  const tee = generateKeyPairSync("ml-kem-768");
  const recovery = generateKeyPairSync("ml-kem-768");
  const encryptCalls: GcpKmsEncryptInput[] = [];
  const signCalls: GcpKmsAsymmetricSignInput[] = [];
  gcpKmsMock.client = createLocalKmsClient({ encryptCalls, signCalls, signer: signer.privateKey });
  const decrypt = vi.spyOn(gcpKmsMock.client, "decrypt");
  const tx = createCapturingTransaction();
  const userId = "member-recipient-test";
  stubHostedCryptoEnv({ cloudflarePublicJwk: previous.publicKey.export({ format: "jwk" }), signerPublicKeyPem: signer.publicKeyPem });
  const old = await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain, prisma: tx.prisma, reason: "recipient rotation test", userId,
  });
  const oldWrap = findHostedDomainRootWrap({ envelope: old, recipient: "cloudflare-automation-secret" });
  assert.ok(oldWrap?.kind === "ml-kem-768-hkdf-sha256-aes-256-gcm");
  const row = {
    id: "batch-02", userId, domain, rootKeyId: old.rootKeyId,
    status: "active", updatedAt: old.updatedAt, signedEnvelopeJson: old,
  };
  const query = vi.spyOn(tx.prisma, "$queryRaw").mockResolvedValue([row]);
  const write = vi.spyOn(tx.prisma, "$executeRaw").mockResolvedValue(1);
  const transaction = vi.fn(async <T>(fn: (client: Prisma.TransactionClient) => Promise<T>) => {
    const before = [encryptCalls.length, signCalls.length, decrypt.mock.calls.length];
    try { return await fn(tx.prisma); } finally {
      expect([encryptCalls.length, signCalls.length, decrypt.mock.calls.length]).toEqual(before);
    }
  });
  const prisma = Object.assign(tx.prisma, { $transaction: transaction });
  const batch = () => rotateHostedDomainRootsToActiveRecipientBatch({ afterId: "batch-01", limit: 1, prisma });
  await expect(batch()).resolves.toEqual({ conflicts: 0, rotated: 0, nextCursor: row.id });
  query.mockClear();
  stubHostedCryptoEnv({ cloudflarePublicJwk: active.publicKey.export({ format: "jwk" }), signerPublicKeyPem: signer.publicKeyPem });
  vi.stubEnv("HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID", "automation-v2");
  vi.stubEnv("HOSTED_CRYPTO_TEE_RUNTIME_KEY_ID", "tee-v2");
  vi.stubEnv("HOSTED_CRYPTO_TEE_RUNTIME_POLICY_ID", "attestation-v2");
  vi.stubEnv("HOSTED_CRYPTO_TEE_RUNTIME_PUBLIC_JWK", JSON.stringify(tee.publicKey.export({ format: "jwk" })));
  vi.stubEnv("HOSTED_CRYPTO_RECOVERY_KEY_ID", "recovery-v2");
  vi.stubEnv("HOSTED_CRYPTO_RECOVERY_PUBLIC_JWK", JSON.stringify(recovery.publicKey.export({ format: "jwk" })));
  await expect(batch()).resolves.toEqual({ conflicts: 0, rotated: 1, nextCursor: row.id });
  const [template, ...params] = query.mock.calls[0]!;
  assert.ok(!("sql" in template));
  const selection = Prisma.sql(template, ...params);
  expect(selection.text.replace(/\s+/gu, " ")).toContain("WHERE status = 'active' AND domain IN ('ingress', 'runtime') AND id > $1 ORDER BY id ASC LIMIT $2");
  expect(selection.values).toEqual(["batch-01", 1]);
  expect(String(query.mock.calls[1]![0])).toMatch(/SELECT id FROM hosted_member WHERE id = .* FOR KEY SHARE/);
  expect(query.mock.calls[1]!.slice(1)).toEqual([userId]);
  expect(query.mock.invocationCallOrder[1]).toBeLessThan(write.mock.invocationCallOrder[0]!);
  const [lock, demote, insert, audit] = write.mock.calls;
  expect(String(lock![0])).toContain("pg_advisory_xact_lock");
  expect(String(demote![0])).toContain("SET status = 'decrypt_only'");
  expect(demote!.slice(1)).toEqual([row.id, userId, domain, old.rootKeyId, row.updatedAt, JSON.stringify(old)]);
  expect(String(insert![0])).toContain("'active'::hosted_crypto_envelope_status");
  expect(insert!.at(-1)).toBe(old.rootKeyId);
  const fresh = parseHostedDomainRootKeyEnvelope(JSON.parse(String(insert![5])));
  expect(fresh.generation).toBe(old.generation + 1);
  expect(fresh.rootKeyId).not.toBe(old.rootKeyId);
  expect(String(audit![0])).toContain("INSERT INTO hosted_user_crypto_audit");
  expect(audit).toContain(fresh.rootKeyId);
  await expect(verifyHostedDomainRootEnvelopeSignatureWithPublicKey({ envelope: fresh, publicKeyPem: signer.publicKeyPem })).resolves.toBe(true);
  const oldBytes = await unwrapHostedDomainRootKeyForRecipient({ privateJwk: previous.privateKey.export({ format: "jwk" }), wrap: oldWrap });
  const freshKeys = [];
  for (const [recipient, recipientKeyId, pair] of [
    ["cloudflare-automation-secret", "automation-v2", active],
    ["tee-runtime-attested", "tee-v2", tee],
    ["recovery-offline", "recovery-v2", recovery],
  ] as const) {
    const wrap = findHostedDomainRootWrap({ envelope: fresh, recipient });
    assert.ok(wrap?.kind === "ml-kem-768-hkdf-sha256-aes-256-gcm");
    expect(wrap.recipientKeyId).toBe(recipientKeyId);
    const key = await unwrapHostedDomainRootKeyForRecipient({ privateJwk: pair.privateKey.export({ format: "jwk" }), wrap });
    expect(key).toHaveLength(32);
    expect(key).not.toEqual(oldBytes);
    freshKeys.push(key);
  }
  expect(freshKeys[0]).toEqual(freshKeys[1]);
  expect(freshKeys[0]).toEqual(freshKeys[2]);
  expect(encryptCalls).toHaveLength(domain === "ingress" ? 2 : 0);
  expect(signCalls).toHaveLength(2);
  if (domain === "ingress") {
    for (const [envelope, expected] of [[old, oldBytes], [fresh, freshKeys[0]]] as const) {
      query.mockResolvedValueOnce([{
        ...row, rootKeyId: envelope.rootKeyId, signedEnvelopeJson: envelope,
        status: envelope === old ? "decrypt_only" : "active",
      }]);
      const opened = await unwrapHostedDomainRootForWebByRootKeyId({ domain, prisma, rootKeyId: envelope.rootKeyId, userId });
      expect(opened.rootKey).toEqual(expected);
    }
  }
  write.mockClear().mockResolvedValueOnce(1).mockResolvedValueOnce(0);
  await expect(batch()).resolves.toEqual({ conflicts: 1, rotated: 0, nextCursor: row.id });
  expect(write).toHaveBeenCalledTimes(2);
  query.mockResolvedValue([{ ...row, rootKeyId: fresh.rootKeyId, signedEnvelopeJson: fresh }]);
  await expect(batch()).resolves.toEqual({ conflicts: 0, rotated: 0, nextCursor: row.id });
  expect(transaction).toHaveBeenCalledTimes(2);
  const signCount = signCalls.length;
  query.mockResolvedValueOnce([{ ...row, signedEnvelopeJson: {
    ...old, authoritySignature: { ...old.authoritySignature, alg: "GCP-KMS-EC-P256-SHA256" },
  } }]);
  await expect(batch()).rejects.toThrow(/authoritySignature.alg must be GCP-KMS-ML-DSA-65/);
  query.mockResolvedValueOnce([{ ...row, signedEnvelopeJson: {
    ...old, wraps: old.wraps.map(w => w === oldWrap ? { ...w, kind: "p256-ecdh-aesgcm" } : w),
  } }]);
  await expect(batch()).rejects.toThrow(/kind must be ml-kem-768/);
  expect(signCalls).toHaveLength(signCount);
  expect(transaction).toHaveBeenCalledTimes(2);

  // A verified recipient context for a previous environment needs a fresh root.
  vi.stubEnv("HOSTED_CRYPTO_ENV", "next-environment");
  await expect(batch()).resolves.toMatchObject({ rotated: 1 });
  vi.stubEnv("HOSTED_CRYPTO_ENV", "test");
  vi.stubEnv("HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID", "automation-v3");
  await expect(batch()).resolves.toMatchObject({ rotated: 1 });
  query.mockResolvedValue([]);
  await expect(batch()).resolves.toEqual({ conflicts: 0, rotated: 0, nextCursor: null });
});

test("historical authority verify-key omissions stay retryable across request scopes", async () => {
  setHostedSecureBoxStringTestCodecForTests(null);
  const historicalAuthorityKeyVersion = `${AUTHORITY_KEY_VERSION}/historical`;
  const historicalSigner = await generateAuthoritySigningKeyPair();
  const currentSigner = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const decryptMetrics = createLocalKmsDecryptMetrics();
  gcpKmsMock.client = createLocalKmsClient({
    decryptMetrics,
    encryptCalls: [],
    signCalls: [],
    signer: historicalSigner.privateKey,
  });
  stubHostedCryptoEnv({
    authorityKeyVersionName: historicalAuthorityKeyVersion,
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: historicalSigner.publicKeyPem,
  });
  const tx = createCapturingTransaction();
  const memberId = "member-historical-authority-root";
  const {
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    unwrapHostedDomainRootsForWebByRootKeyIds,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );

  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control",
    prisma: tx.prisma,
    reason: "test.historical-authority",
    userId: memberId,
  });
  const envelope = tx.persistedEnvelopes[0];
  assert.ok(envelope);
  expect(envelope.authoritySignature.keyVersionName)
    .toBe(historicalAuthorityKeyVersion);
  const references = [{
    domain: "control" as const,
    rootKeyId: envelope.rootKeyId,
    userId: memberId,
  }];

  gcpKmsMock.client = createLocalKmsClient({
    decryptMetrics,
    encryptCalls: [],
    signCalls: [],
    signer: currentSigner.privateKey,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: currentSigner.publicKeyPem,
  });
  resetLocalKmsDecryptMetrics(decryptMetrics);
  let missingKeyError: unknown = null;
  await runWithHostedDomainRootUnwrapCache(async () => {
    missingKeyError = await unwrapHostedDomainRootsForWebByRootKeyIds({
      prisma: tx.prisma,
      references,
      retainFailureInScopedCache: true,
    }).then(() => null, (error: unknown) => error);
  });
  expect(missingKeyError).toBeInstanceOf(Error);
  expect((missingKeyError as Error).message)
    .toMatch(/not trusted for verification/u);
  expect(decryptMetrics.calls).toHaveLength(0);

  stubHostedCryptoEnv({
    authorityVerifyKeyringJson: JSON.stringify({
      [historicalAuthorityKeyVersion]: {
        publicKeyPem: historicalSigner.publicKeyPem,
        status: "verify_only",
      },
    }),
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: currentSigner.publicKeyPem,
  });
  resetLocalKmsDecryptMetrics(decryptMetrics);
  await runWithHostedDomainRootUnwrapCache(async () => {
    const [root] = await unwrapHostedDomainRootsForWebByRootKeyIds({
      prisma: tx.prisma,
      references,
      retainFailureInScopedCache: true,
    });
    assert.ok(root);
    expect(root.rootKey.some((byte) => byte !== 0)).toBe(true);
    root.rootKey.fill(0);
  });
  expect(decryptMetrics.calls).toHaveLength(1);
});

test("Linq authority batch retains metadata validation failures only for the current request", async () => {
  type MetadataTestRow = Omit<
    ReturnType<typeof buildBatchEnvelopeRows>[number],
    "signedEnvelopeJson"
  > & { signedEnvelopeJson: unknown };
  const variants: Array<{
    mutate: (
      rows: MetadataTestRow[],
      targetUserId: string,
    ) => MetadataTestRow[];
    name: string;
  }> = [
    {
      mutate: (rows, targetUserId) =>
        rows.filter((row) => row.userId !== targetUserId),
      name: "missing row",
    },
    {
      mutate: (rows, targetUserId) => rows.map((row) =>
        row.userId === targetUserId
          ? { ...row, signedEnvelopeJson: {} }
          : row
      ),
      name: "malformed envelope",
    },
    {
      mutate: (rows, targetUserId) => {
        const otherEnvelope = rows.find((row) => row.userId !== targetUserId)
          ?.signedEnvelopeJson;
        if (!otherEnvelope) {
          throw new Error("Expected another envelope for the binding mismatch.");
        }
        return rows.map((row) => row.userId === targetUserId
          ? { ...row, signedEnvelopeJson: otherEnvelope }
          : row);
      },
      name: "root binding mismatch",
    },
    {
      mutate: (rows, targetUserId) => rows.map((row) => {
        if (row.userId !== targetUserId) {
          return row;
        }
        const envelope = parseHostedDomainRootKeyEnvelope(row.signedEnvelopeJson);
        return {
          ...row,
          signedEnvelopeJson: {
            ...envelope,
            authoritySignature: {
              ...envelope.authoritySignature,
              signature: "AA==",
            },
          },
        };
      }),
      name: "signature failure",
    },
  ];

  for (const variant of variants) {
    const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
    const records = await createBatchPrivateFieldRecords({
      memberIds: [
        `member-batch-retained-${variant.name.replaceAll(" ", "-")}`,
        `member-batch-retained-${variant.name.replaceAll(" ", "-")}-other`,
      ],
      tx,
    });
    const record = records.identityRecords[0];
    const siblingRecord = records.identityRecords[1];
    if (!record || !siblingRecord) {
      throw new Error("Expected two private-field fixtures.");
    }
    const healthyFindMany = createBatchEnvelopeFindMany(tx);
    let failMetadata = true;
    const envelopeFindMany = vi.fn(async (
      input: Parameters<typeof healthyFindMany>[0],
    ) => {
      const rows: MetadataTestRow[] = await healthyFindMany(input);
      return failMetadata
        ? variant.mutate(rows, record.memberId)
        : rows;
    });
    const prisma = Object.assign(tx.prisma, {
      hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
    });
    const { runWithHostedDomainRootUnwrapCache } = await import(
      "../src/lib/hosted-crypto/domain-root-unwrap-cache"
    );
    const decrypt = (selectedRecords = [record]) => decryptHostedWebNullableFields({
      entries: selectedRecords.map((selectedRecord) => ({
        field: "hosted-member-identity.phone-number",
        memberId: selectedRecord.memberId,
        value: selectedRecord.phoneNumberEncrypted,
      })),
      prisma,
      retainFailureInScopedCache: true,
    });

    resetLocalKmsDecryptMetrics(decryptMetrics);
    await runWithHostedDomainRootUnwrapCache(async () => {
      const firstFailure = await decrypt([record, siblingRecord]).then(
        () => null,
        (error: unknown) => error,
      );
      expect(firstFailure, variant.name).not.toBeNull();
      await expect(decrypt([record]), variant.name).rejects.toBe(firstFailure);
      await expect(decrypt([siblingRecord]), variant.name).resolves.toHaveLength(1);
    });
    expect(envelopeFindMany, variant.name).toHaveBeenCalledTimes(2);
    expect(decryptMetrics.calls, variant.name).toHaveLength(1);

    failMetadata = false;
    await runWithHostedDomainRootUnwrapCache(async () => {
      await expect(decrypt(), variant.name).resolves.toHaveLength(1);
    });
    expect(envelopeFindMany, variant.name).toHaveBeenCalledTimes(3);
    expect(decryptMetrics.calls, variant.name).toHaveLength(2);
  }
});

test("a retained root failure stops a mixed batch before new metadata or KMS work", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const records = await createBatchPrivateFieldRecords({
    memberIds: ["member-batch-retained-mixed-1", "member-batch-retained-mixed-2"],
    tx,
  });
  const first = records.identityRecords[0];
  const second = records.identityRecords[1];
  if (!first || !second) {
    throw new Error("Expected two private-field fixtures.");
  }
  const envelopeFindMany = createBatchEnvelopeFindMany(tx);
  const prisma = Object.assign(tx.prisma, {
    hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
  });
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );

  resetLocalKmsDecryptMetrics(decryptMetrics, { failAtCall: 1 });
  await runWithHostedDomainRootUnwrapCache(async () => {
    const transientError = await decryptHostedWebNullableFields({
      entries: [{
        field: "hosted-member-identity.phone-number",
        memberId: first.memberId,
        value: first.phoneNumberEncrypted,
      }],
      prisma,
      retainFailureInScopedCache: true,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(transientError).toBeInstanceOf(Error);
    expect((transientError as Error).message).toBe("Test KMS decrypt failure.");
    const envelopeCallsBeforeMixedBatch = envelopeFindMany.mock.calls.length;
    const kmsCallsBeforeMixedBatch = decryptMetrics.calls.length;
    decryptMetrics.failAtCall = null;

    await expect(decryptHostedWebNullableFields({
      entries: [
        {
          field: "hosted-member-identity.phone-number",
          memberId: first.memberId,
          value: first.phoneNumberEncrypted,
        },
        {
          field: "hosted-member-identity.phone-number",
          memberId: second.memberId,
          value: second.phoneNumberEncrypted,
        },
      ],
      prisma,
      retainFailureInScopedCache: true,
    })).rejects.toThrow("Test KMS decrypt failure.");
    expect(envelopeFindMany).toHaveBeenCalledTimes(envelopeCallsBeforeMixedBatch);
    expect(decryptMetrics.calls).toHaveLength(kmsCallsBeforeMixedBatch);
  });
});

test("batch private-field decrypt zeroizes invalid KMS plaintext and stops before the next chunk", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const memberIds = Array.from({ length: 5 }, (_, index) =>
    `member-batch-invalid-root-${index + 1}`
  );
  const records = await createBatchPrivateFieldRecords({ memberIds, tx });
  const envelopeFindMany = createBatchEnvelopeFindMany(tx);
  const prisma = Object.assign(tx.prisma, {
    hostedUserCryptoEnvelope: { findMany: envelopeFindMany },
  });

  resetLocalKmsDecryptMetrics(decryptMetrics, {
    invalidPlaintextAtCall: 2,
    yieldBeforeReturn: true,
  });
  const invalidRootError = await decryptHostedWebNullableStrings({
    field: "hosted-member-identity.phone-number",
    prisma,
    values: records.identityRecords.map((record) => ({
      memberId: record.memberId,
      value: record.phoneNumberEncrypted,
    })),
  }).then(() => null, (error: unknown) => error);
  expect(invalidRootError).toBeInstanceOf(Error);
  expect((invalidRootError as Error).message)
    .toMatch(/decrypt returned invalid root length/u);
  expect(envelopeFindMany).toHaveBeenCalledTimes(1);
  expect(decryptMetrics.calls).toHaveLength(4);
  expect(decryptMetrics.maxConcurrent).toBeGreaterThanOrEqual(1);
  expect(decryptMetrics.maxConcurrent).toBeLessThanOrEqual(4);
  expect(decryptMetrics.returnedPlaintexts).toHaveLength(4);
  expect(decryptMetrics.returnedPlaintexts.every((plaintext) =>
    plaintext.every((byte) => byte === 0)
  )).toBe(true);
});

test("a 500-payload dirty page unwraps each root once and preserves payload authentication", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache } = await import("../src/lib/hosted-crypto/domain-root-unwrap-cache");
  const { sealHostedDeviceSyncDirtyPayloadJson } = await import("../src/lib/device-sync/prisma-store/dirty-payloads");
  const { PrismaHostedDirtyConnectionStore } = await import("../src/lib/device-sync/prisma-store/dirty-connections");
  const userId = "member-test-dirty-hydration";
  const connectionId = "dsc_test_dirty_hydration";
  const dirtyAt = new Date("2026-08-11T12:00:00.000Z");
  await provisionActiveHostedDomainRootEnvelopeForUserOnly({ domain: "device", prisma: tx.prisma,
    reason: "test.dirty-hydration", userId });
  const payloadRows = await runWithHostedDomainRootUnwrapCache(async () => {
    const rows = [];
    for (let index = 0; index < 500; index += 1) {
      const id = `dsp_hydration_${index}`;
      const dirtyRevision = BigInt(index + 1);
      rows.push({ connectionId, dirtyRevision, id, provider: "junction",
        resourceEncrypted: await sealHostedDeviceSyncDirtyPayloadJson({ connectionId, dirtyRevision,
          payloadId: id, prisma: tx.prisma, provider: "junction", userId,
          value: { count: 1, jobKind: "resource", payload: { webhookDataJson: JSON.stringify({ ordinal: index }) },
            resource: "heartrate", resourceCategory: "timeseries", sourceProviderSlug: "garmin" } }),
      });
    }
    return rows;
  });
  const counting = createEnvelopeReadCountingClient(tx.prisma);
  const findPayloads = vi.fn(async () => payloadRows);
  const prisma = {
    ...counting.client,
    $queryRaw: async (...args: Parameters<typeof tx.prisma.$queryRaw>) => {
      const statement = args[0];
      return "sql" in statement && statement.sql.includes('from "device_sync_dirty_connection"')
        ? [{ connection_id: connectionId }]
        : counting.client.$queryRaw(...args);
    },
    deviceSyncDirtyConnection: { findMany: async () => [{
      connectionId, userId, provider: "junction", dirtyRevision: 500n, processedRevision: 0n,
      createdAt: dirtyAt, updatedAt: dirtyAt, firstDirtyAt: dirtyAt, latestDirtyAt: dirtyAt,
      dirtyResourcesJson: {}, eventCount: 500n, latestTraceId: null, latestEventType: null,
      latestResourceCategory: null, resourceCategoryCountsJson: {}, sourceProviderCountsJson: {},
      windowStart: null, windowEnd: null,
    }] },
    deviceSyncDirtyPayload: { findMany: findPayloads },
  };
  const store = new PrismaHostedDirtyConnectionStore(prisma as never);
  const readPage = () => store.listPendingDirtyConnectionsForUser({ connectionId, limit: 1, userId });
  const expectedPayloads = payloadRows.map((_, ordinal) => JSON.stringify({ ordinal })).sort();
  const decryptsBefore = decryptMetrics.calls.length;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const result = await readPage();
    const resources = Object.values(result.items[0]?.dirtyResources ?? {});
    expect(result.hasMore).toBe(false);
    expect(resources.map((resource) => resource.payload?.webhookDataJson).sort()).toEqual(expectedPayloads);
    expect(counting.readCount()).toBe(attempt);
    expect(decryptMetrics.calls.length - decryptsBefore).toBe(attempt);
    expect(decryptMetrics.returnedPlaintexts.every((key) => key.every((byte) => byte === 0))).toBe(true);
  }
  // Reusing a ciphertext for another row must still fail its per-payload AAD.
  const secondCiphertext = payloadRows[1]!.resourceEncrypted;
  payloadRows[1]!.resourceEncrypted = payloadRows[0]!.resourceEncrypted;
  await expect(readPage()).rejects.toThrow();
  expect(counting.readCount()).toBe(3);
  expect(decryptMetrics.returnedPlaintexts.every((key) => key.every((byte) => byte === 0))).toBe(true);
  payloadRows[1]!.resourceEncrypted = secondCiphertext;
  expect(Object.values((await readPage()).items[0]?.dirtyResources ?? {})).toHaveLength(500);
  expect(counting.readCount()).toBe(4);
  expect(decryptMetrics.calls.length - decryptsBefore).toBe(4);
  expect(findPayloads).toHaveBeenCalledTimes(4);
});

test("domain root unwraps are memoized inside the scoped cache and wiped at scope end", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const {
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    unwrapHostedDomainRootForWeb,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { withJsonError } = await import("../src/lib/device-sync/settings-http");
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );

  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control",
    prisma: tx.prisma,
    reason: "test.provision",
    userId: "member-test-memo",
  });

  const counting = createEnvelopeReadCountingClient(tx.prisma);
  resetLocalKmsDecryptMetrics(decryptMetrics);
  const verify = vi.spyOn(crypto.subtle, "verify");
  const keys: Uint8Array[] = [];
  await withJsonError(async (_request: Request) => {
    const first = await runWithHostedDomainRootUnwrapCache(() => unwrapHostedDomainRootForWeb({
      domain: "control",
      prisma: counting.client,
      userId: "member-test-memo",
    }));
    const readsAfterFirst = counting.readCount();
    assert.ok(readsAfterFirst > 0);

    const second = await unwrapHostedDomainRootForWeb({
      domain: "control",
      prisma: counting.client,
      userId: "member-test-memo",
    });
    assert.equal(counting.readCount(), readsAfterFirst);

    // Callers receive independent copies so per-call zeroization cannot
    // corrupt later unwraps.
    assert.notEqual(first.rootKey, second.rootKey);
    assert.deepEqual(Array.from(first.rootKey), Array.from(second.rootKey));
    first.rootKey.fill(0);
    assert.ok(second.rootKey.some((byte) => byte !== 0));
    keys.push(second.rootKey);
    return new Response();
  })(new Request("https://example.test/api/fixture"));
  assert.ok(keys[0]);
  expect(verify.mock.calls.filter(([algorithm]) => algorithm === "ML-DSA-65")).toHaveLength(1);
  expect(decryptMetrics.calls).toHaveLength(1);
  verify.mockRestore();

  // Outside a scope every unwrap re-reads (no ambient caching).
  const outside = createEnvelopeReadCountingClient(tx.prisma);
  await unwrapHostedDomainRootForWeb({
    domain: "control",
    prisma: outside.client,
    userId: "member-test-memo",
  });
  const outsideFirst = outside.readCount();
  await unwrapHostedDomainRootForWeb({
    domain: "control",
    prisma: outside.client,
    userId: "member-test-memo",
  });
  assert.ok(outside.readCount() > outsideFirst);
});

test("a bearer request opens its auth rows and route payload with one control root read and one KMS decrypt", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { sealAuthRecord, openAuthRecord } = await import("../src/lib/better-auth/record-crypto");
  const { readHostedNativeMemberAuth } = await import("../src/lib/better-auth/native-auth");
  const { serializeHostedNativeSessionToken } = await import("../src/lib/better-auth/transport");
  const { withJsonError } = await import("../src/lib/device-sync/settings-http");
  const { getPrisma } = await import("../src/lib/prisma");
  const id = "member-crypto-route", token = "c".repeat(32);
  const createdAt = new Date(), expiresAt = new Date(createdAt.getTime() + 3_600_000);
  const member = { id, createdAt, updatedAt: createdAt, suspendedAt: null, billingStatus: "active" };
  vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 43).toString("base64url"));
  vi.stubEnv("HOSTED_BETTER_AUTH_SECRET", Buffer.alloc(32, 44).toString("base64url"));
  vi.stubEnv("HOSTED_ONBOARDING_PUBLIC_BASE_URL", "https://crypto.example.test");
  await provisionActiveHostedDomainRootEnvelopeForUserOnly({ domain: "control", prisma: tx.prisma, reason: "test.seed", userId: id });
  const user = await sealAuthRecord("user", { id, email: "member@example.test", emailVerified: true, name: "", createdAt, updatedAt: createdAt }, tx.prisma);
  const session = await sealAuthRecord("session", { id: "crypto-route-session", token, userId: id, expiresAt, createdAt, updatedAt: createdAt }, tx.prisma);
  const counting = createEnvelopeReadCountingClient(tx.prisma);
  const prisma = new Proxy(getPrisma(), {
    get(target, property, receiver) {
      if (property === "hostedMember") return { findUnique: async () => member };
      if (property === "hostedAuthRecord") return {
        findUnique: async () => session,
        findMany: async ({ where }: { where: { model: string } }) => [where.model === "session" ? session : user],
      };
      if (property in counting.client) return Reflect.get(counting.client, property);
      return Reflect.get(target, property, receiver);
    },
  });
  resetLocalKmsDecryptMetrics(decryptMetrics);
  const handler = withJsonError(async (request: Request) => {
    const auth = await readHostedNativeMemberAuth(request, prisma);
    expect(auth.member.id).toBe(id);
    await openAuthRecord(user, prisma);
    return new Response();
  });
  for (let requests = 1; requests <= 2; requests++) {
    const response = await handler(new Request("https://crypto.example.test/api/companion/session", {
      headers: { authorization: `Bearer ${serializeHostedNativeSessionToken(token)}` },
    }));
    expect(response.status).toBe(200);
    expect(counting.readCount()).toBe(requests);
    expect(decryptMetrics.calls).toHaveLength(requests);
  }
});

test("a prepared-only root scope rejects cache misses before KMS", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const {
    HostedDomainRootPreparationMismatchError,
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    unwrapHostedDomainRootForWeb,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const {
    runWithHostedDomainRootProviderCallsDisabled,
    runWithHostedDomainRootUnwrapCache,
  } = await import("../src/lib/hosted-crypto/domain-root-unwrap-cache");
  const userId = "member-test-prepared-only-cache-miss";
  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control",
    prisma: tx.prisma,
    reason: "test.prepared-only-cache-miss",
    userId,
  });

  await runWithHostedDomainRootUnwrapCache(async () => {
    await expect(runWithHostedDomainRootProviderCallsDisabled(() =>
      unwrapHostedDomainRootForWeb({
        domain: "control",
        prisma: tx.prisma,
        userId,
      })
    )).rejects.toBeInstanceOf(HostedDomainRootPreparationMismatchError);
  });

  assert.equal(decryptMetrics.calls.length, 0);
});

test("a prepared domain root warms the scoped active key before its row exists", async () => {
  const { decryptMetrics, tx } =
    await createHostedWebCryptoTransactionFixture();
  const {
    prepareHostedCryptoDomainRootCandidates,
    prewarmPreparedHostedCryptoDomainRootForWeb,
    unwrapHostedDomainRootForWeb,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );
  const userId = "member-test-prepared-prewarm";
  const prepared = await prepareHostedCryptoDomainRootCandidates({
    domains: ["control"],
    prisma: tx.prisma,
    userId,
  });
  const counting = createEnvelopeReadCountingClient(tx.prisma);

  await runWithHostedDomainRootUnwrapCache(async () => {
    await prewarmPreparedHostedCryptoDomainRootForWeb({
      domain: "control",
      prepared,
      userId,
    });
    const root = await unwrapHostedDomainRootForWeb({
      domain: "control",
      prisma: counting.client,
      userId,
    });
    assert.ok(root.rootKey.some((byte) => byte !== 0));
    root.rootKey.fill(0);
  });

  assert.equal(counting.readCount(), 0);
  assert.equal(decryptMetrics.calls.length, 1);
  assert.equal(tx.persistedEnvelopes.length, 0);
});

test.each(["create", "replace", "consent_revoked", "suspended", "root_race"] as const)(
  "connection %s prepares KMS before its transaction and rechecks authority",
  async (scenario) => {
    const { tx } = await createHostedWebCryptoTransactionFixture();
    const { PrismaHostedConnectionStore } = await import(
      "../src/lib/device-sync/prisma-store/connections"
    );
    const steps: string[] = [];
    assert.ok(gcpKmsMock.client);
    gcpKmsMock.client = createStepRecordingKmsClient({ client: gcpKmsMock.client, steps });
    const userId = "member-connection-prepared-root";
    let insideTransaction = false;
    const state: { stored: HostedConnectionRecord | null } = { stored: null };
    let attempts = 0;
    const { prepareHostedCryptoDomainRootCandidates } = await import("../src/lib/hosted-crypto/domain-root-store");
    const winner = scenario === "root_race"
      ? (await prepareHostedCryptoDomainRootCandidates({ domains: ["device"], prisma: tx.prisma, userId })).get("device")
      : null;
    const active = (await prepareHostedCryptoDomainRootCandidates({
      domains: ["device"], prisma: tx.prisma, userId,
    })).get("device");
    assert.ok(active);
    tx.persistedEnvelopes.push(active);
    const baseQuery = tx.prisma.$queryRaw.bind(tx.prisma);
    const client = Object.assign(tx.prisma, {
      async $queryRaw<T = unknown>(...args: Parameters<Prisma.TransactionClient["$queryRaw"]>): Promise<T> {
        const query = args[0] as TemplateStringsArray | Prisma.Sql;
        const sql = !Array.isArray(query) && "sql" in query ? query.sql : query.join("?");
        if (sql.includes('from "hosted_member"')) {
          steps.push("member.lock");
          return [] as T;
        }
        if (sql.includes("suspended_at")) {
          return [{ suspendedAt: insideTransaction && scenario === "suspended" ? new Date() : null }] as T;
        }
        if (sql.includes("device_sync_dirty_connection")) {
          return [] as T;
        }
        return baseQuery<T>(...args);
      },
      async $transaction<T>(run: (transaction: Prisma.TransactionClient) => Promise<T>): Promise<T> {
        attempts += 1;
        if (winner && attempts === 1) tx.persistedEnvelopes.splice(0, 1, winner);
        steps.push("transaction.begin");
        insideTransaction = true;
        try {
          return await run(client);
        } finally {
          insideTransaction = false;
          steps.push("transaction.end");
        }
      },
      hostedConsentGrant: {
        async findUnique() {
          return {
            scope: "launch.health-data",
            status: insideTransaction && scenario === "consent_revoked" ? "revoked" : "granted",
          };
        },
      },
      deviceConnection: {
        async findUnique() { return state.stored; },
        async findFirst() { return null; },
        async create({ data }: { data: Record<string, unknown> }) {
          steps.push("connection.write");
          state.stored = Object.assign(createHostedRuntimeDeviceSecretRecord({
            accessTokenEncrypted: "",
            connectionId: "dsc_prepared",
            externalAccountIdEncrypted: "",
            refreshTokenEncrypted: "",
            tokenVersion: 1,
            userId,
          }), data);
          return state.stored;
        },
        async update({ data }: { data: Record<string, unknown> }) {
          steps.push("connection.write");
          assert.ok(state.stored);
          state.stored = Object.assign({}, state.stored, data);
          return state.stored;
        },
      },
    });
    // The full store uses the real crypto implementation and only this narrow
    // in-memory database boundary; KMS performs real local envelope cryptography.
    const { createPrismaClient } = await import("../src/lib/prisma");
    const backingClient = createPrismaClient({
      databaseUrl: "postgresql://postgres:postgres@127.0.0.1:5432/murph_test",
      poolMax: 1,
    });
    const prisma = new Proxy(backingClient, {
      get(target, property) {
        const owner = Reflect.has(client, property) ? client : target;
        const value = Reflect.get(owner, property, owner);
        return typeof value === "function" ? value.bind(owner) : value;
      },
    });
    const store = new PrismaHostedConnectionStore({
      prisma,
      providerAccountBlindIndexKey: Buffer.alloc(32, 17),
    });
    const input = {
      connectedAt: "2026-09-01T12:00:00.000Z",
      existingAccountPolicy: "replace" as const,
      externalAccountId: "account-prepared-root",
      ownerId: userId,
      provider: "oura",
      tokens: { accessToken: "access-old", refreshToken: "refresh-old" },
    };
    if (scenario === "consent_revoked" || scenario === "suspended") {
      await expect(store.upsertConnection(input)).rejects.toMatchObject({
        code: scenario === "suspended" ? "CONNECTION_OWNER_SUSPENDED" : "HEALTH_DATA_CONSENT_REQUIRED",
      });
      expect(steps).not.toContain("connection.write");
      expect(tx.persistedEnvelopes).toEqual([active]);
    } else {
      const { runWithHostedDomainRootUnwrapCache } = await import(
        "../src/lib/hosted-crypto/domain-root-unwrap-cache"
      );
      const created = await runWithHostedDomainRootUnwrapCache(() => store.upsertConnection(input));
      expect(created.externalAccountId).toBe(input.externalAccountId);
      if (scenario === "replace") {
        await store.upsertConnection({
          ...input,
          connectedAt: "2026-09-02T12:00:00.000Z",
          tokens: { accessToken: "access-new", refreshToken: "refresh-new" },
        });
      }
      assert.ok(state.stored);
      expect(state.stored.tokenVersion).toBe(scenario === "replace" ? 2 : 1);
      expect(parseSerializedHostedSecureBoxEnvelope(state.stored.accessTokenEncrypted ?? "").rootKeyId)
        .toBe(tx.persistedEnvelopes[0]?.rootKeyId);
    }
    if (scenario === "root_race") {
      expect(attempts).toBe(2);
      expect(steps.filter((step) => step === "connection.write")).toHaveLength(1);
    }
    await backingClient.$disconnect();
    let locked = false;
    for (const step of steps) {
      if (step === "transaction.begin") locked = true;
      if (step === "transaction.end") locked = false;
      if (step.startsWith("kms.")) expect(locked, step).toBe(false);
    }
    expect(steps).toContain("kms.decrypt");
    expect(steps.indexOf("kms.decrypt")).toBeLessThan(steps.indexOf("member.lock"));
  },
);

test.each([
  { existing: [] },
  { existing: ["control"] },
  { existing: ["ingress"] },
  { existing: ["control", "ingress"] },
] as const)("prepares control/ingress from one metadata snapshot: $existing", async ({ existing }) => {
  const steps: string[] = [];
  const { tx, decryptMetrics } = await createHostedWebCryptoTransactionFixture(
    () => createStepRecordingTransaction(steps),
  );
  const {
    prepareHostedCryptoDomainRootCandidates,
    prepareHostedDomainRootForWeb,
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    revalidatePreparedHostedDomainRootForWebTx,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );
  const userId = "member-test-batch-discovery";
  const domains = ["control", "ingress"] as const;
  for (const domain of existing) {
    await provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain, prisma: tx.prisma, reason: "test.seed", userId,
    });
  }
  steps.length = 0;
  await runWithHostedDomainRootUnwrapCache(async () => {
    const preparedCandidates = await prepareHostedCryptoDomainRootCandidates({
      domains, maxConcurrency: 2, prisma: tx.prisma, userId,
    });
    const preparedRoots = await Promise.all(domains.map((domain) =>
      prepareHostedDomainRootForWeb({
        domain, preparedCandidates, prisma: tx.prisma, reason: "test.batch", userId,
      }),
    ));
    expect(steps).toEqual(["db.read-active-root-snapshot"]);
    expect(decryptMetrics.calls).toHaveLength(2);
    for (const prepared of preparedRoots) {
      await revalidatePreparedHostedDomainRootForWebTx({ prepared, tx: tx.prisma });
    }
    expect(decryptMetrics.calls).toHaveLength(2);
    expect(steps.filter((step) => step === "db.advisory-lock")).toHaveLength(2);
    expect(steps.filter((step) => step === "db.read-active-envelope")).toHaveLength(2);
    expect(tx.persistedEnvelopes).toHaveLength(2);
  });
  expect(decryptMetrics.returnedPlaintexts.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true);
});

test.each([
  { kind: "phone", value: "+12025550123", reject: false },
  { kind: "email", value: "member@example.test", reject: false },
  { kind: "phone", value: "+12025550123", reject: true },
  { kind: "email", value: "member@example.test", reject: true },
] as const)("OTP reauthentication send scopes real root preparation: $kind, reject=$reject", async ({ kind, value, reject }) => {
  const { tx, decryptMetrics } = await createHostedWebCryptoTransactionFixture();
  const store = await import("../src/lib/hosted-crypto/domain-root-store");
  const cache = await import("../src/lib/hosted-crypto/domain-root-unwrap-cache");
  const admission = await import("../src/lib/better-auth/admission");
  const bound = await import("../src/lib/better-auth/bound-reauthentication");
  const config = await import("../src/lib/better-auth/config");
  const sender = await import("../src/lib/better-auth/send-otp");
  const { sendHostedAuthOtpRequest } = await import("../src/lib/better-auth/otp-request");
  const { createHostedLinqParticipantContact } = await import("../src/lib/hosted-onboarding/linq-participant-contact");
  const userId = "member-test-reauthentication";
  await store.provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control", prisma: tx.prisma, reason: "test.seed", userId,
  });
  const contact = createHostedLinqParticipantContact({ kind, value });
  assert.ok(contact);
  vi.spyOn(admission, "admitHostedAuthOtpRequest").mockResolvedValue({
    contact, reauthenticate: true, code: undefined, inviteCode: undefined, timeZone: null,
  });
  vi.stubEnv("HOSTED_BETTER_AUTH_ENABLED", "true");
  vi.spyOn(config, "requireHostedBetterAuthConfig").mockReturnValue({
    baseURL: "https://www.withmurph.ai", secret: "synthetic-auth-secret",
  });
  const rejected = new Error("Synthetic linked-contact rejection");
  const retainedKeys: Uint8Array[] = [];
  // Keep the real crypto preparation/cache boundary; substitute only identity
  // reads and delivery, whose existing suites prove account binding and OTPs.
  vi.spyOn(bound, "prepareHostedReauthentication").mockImplementation(async () => {
    const preparedControlRoot = await store.prepareHostedDomainRootForWeb({
      domain: "control", prepareMissing: false, prisma: tx.prisma, userId,
      reason: "hosted-auth.bound-reauthentication",
    });
    for (const pending of cache.getHostedDomainRootUnwrapCache()!.values()) {
      retainedKeys.push((await pending).rootKey);
    }
    if (reject) throw rejected;
    return { memberId: userId, preparedControlRoot, commitMember: async () => undefined };
  });
  const send = vi.spyOn(sender, "sendHostedAuthOtp").mockResolvedValue();
  const request = new Request("https://www.withmurph.ai/api/auth/otp/send", { method: "POST" });
  if (reject) {
    await expect(sendHostedAuthOtpRequest(request, "browser")).rejects.toBe(rejected);
    expect(send).not.toHaveBeenCalled();
  } else {
    await sendHostedAuthOtpRequest(request, "browser");
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ contact }));
  }
  expect(decryptMetrics.calls).toHaveLength(1);
  expect(retainedKeys.length).toBeGreaterThan(0);
  expect(retainedKeys.every((key) => key.every((byte) => byte === 0))).toBe(true);
  expect(cache.getHostedDomainRootUnwrapCache()).toBeUndefined();
});

test("an empty supplied candidate map does not authorize a missing active root", async () => {
  const { tx, signCalls, decryptMetrics } = await createHostedWebCryptoTransactionFixture();
  const { prepareHostedDomainRootForWeb } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache } = await import("../src/lib/hosted-crypto/domain-root-unwrap-cache");
  await runWithHostedDomainRootUnwrapCache(async () => {
    await expect(prepareHostedDomainRootForWeb({
      domain: "control", preparedCandidates: new Map(), prisma: tx.prisma,
      reason: "test.missing-active", userId: "member-test-missing-active",
    })).rejects.toMatchObject({ name: "HostedDomainRootEnvelopeUnavailableError" });
  });
  expect(signCalls).toHaveLength(0);
  expect(decryptMetrics.calls).toHaveLength(0);
  expect(tx.persistedEnvelopes).toHaveLength(0);
});

test("the prepared Web root token commits and reuses only its exact scoped root", async () => {
  const { tx } = await createHostedWebCryptoTransactionFixture();
  const {
    prepareHostedDomainRootForWeb,
    readPreparedHostedDomainRootForWebLocal,
    revalidatePreparedHostedDomainRootForWebTx,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );
  const userId = "member-test-prepared-web-root";

  await runWithHostedDomainRootUnwrapCache(async () => {
    const prepared = await prepareHostedDomainRootForWeb({
      domain: "control",
      prisma: tx.prisma,
      reason: "test.prepared-web-root",
      userId,
    });
    const serializedClone = JSON.parse(JSON.stringify(prepared)) as typeof prepared;
    expect(() => readPreparedHostedDomainRootForWebLocal(serializedClone)).toThrow(
      /not the exact prepared scoped cache entry/u,
    );
    assert.equal(tx.persistedEnvelopes.length, 0);
    const local = readPreparedHostedDomainRootForWebLocal(prepared);
    const committed = await revalidatePreparedHostedDomainRootForWebTx({
      prepared,
      tx: tx.prisma as Prisma.TransactionClient,
    });
    assert.equal(committed.rootKeyId, prepared.rootKeyId);
    assert.equal(committed.root, local.root);
  });

  assert.equal(tx.persistedEnvelopes.length, 1);
});

test("dirty payload revision rebinding preserves real ciphertext AAD without another KMS call", async () => {
  const { tx, decryptMetrics, encryptCalls, signCalls } = await createHostedWebCryptoTransactionFixture();
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache, runWithHostedDomainRootProviderCallsDisabled } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );
  const {
    openHostedDeviceSyncDirtyPayloadJson,
    prepareHostedDeviceSyncDirtyPayloadCrypto,
    rebindHostedDeviceSyncDirtyPayloadRevision,
    revalidatePreparedHostedDeviceSyncDirtyPayloadCryptoTx,
    sealHostedDeviceSyncDirtyPayloadJsonFromPreparedCrypto,
  } = await import("../src/lib/device-sync/prisma-store/dirty-payloads");
  const userId = "member-test-payload-rebinding";
  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "device", prisma: tx.prisma, reason: "test.payload-rebinding", userId,
  });
  await runWithHostedDomainRootUnwrapCache(async () => {
    const prepared = await prepareHostedDeviceSyncDirtyPayloadCrypto({ prisma: tx.prisma, userId });
    const identity = { connectionId: "connection-rebinding", dirtyRevision: 2n,
      payloadId: "payload-rebinding", provider: "junction", userId };
    const resource = { payload: { webhookDataJson: JSON.stringify({ value: 321 }) } };
    const value = await sealHostedDeviceSyncDirtyPayloadJsonFromPreparedCrypto({
      ...identity, prepared, value: resource,
    });
    const callsBefore = [decryptMetrics.calls.length, encryptCalls.length, signCalls.length];
    await runWithHostedDomainRootProviderCallsDisabled(async () => {
      await revalidatePreparedHostedDeviceSyncDirtyPayloadCryptoTx({
        prepared, tx: tx.prisma as Prisma.TransactionClient,
      });
      const rebound = await rebindHostedDeviceSyncDirtyPayloadRevision({
        ...identity, prepared, value, nextDirtyRevision: 7n,
      });
      expect(rebound).not.toBe(value);
      const openInput = { ...identity, dirtyRevision: 7n, prisma: tx.prisma, value: rebound };
      expect(await openHostedDeviceSyncDirtyPayloadJson(openInput)).toEqual(resource);
      await expect(openHostedDeviceSyncDirtyPayloadJson({ ...openInput, dirtyRevision: 2n })).rejects.toThrow();
      await expect(openHostedDeviceSyncDirtyPayloadJson({ ...openInput, connectionId: "another-connection" })).rejects.toThrow();
      await expect(rebindHostedDeviceSyncDirtyPayloadRevision({
        ...identity, prepared: { ...prepared }, value, nextDirtyRevision: 7n,
      })).rejects.toThrow("not the exact request-local capability");
      await expect(rebindHostedDeviceSyncDirtyPayloadRevision({
        ...identity, prepared, value, nextDirtyRevision: 1n,
      })).rejects.toThrow("same owner and a newer revision");
      expect([decryptMetrics.calls.length, encryptCalls.length, signCalls.length]).toEqual(callsBefore);
    });
  });
});

test("maximum active-root snapshot serves all Web domains without further metadata reads", async () => {
  const { tx, decryptMetrics, encryptCalls, signCalls } = await createHostedWebCryptoTransactionFixture();
  const store = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );
  const userId = "member-test-snapshot-maximum";
  for (const domain of ["control", "device", "ingress", "runtime"] as const) {
    await store.provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain, prisma: tx.prisma, reason: "test.seed", userId,
    });
  }
  const query = vi.spyOn(tx.prisma, "$queryRaw");
  const signingBefore = [encryptCalls.length, signCalls.length];
  await runWithHostedDomainRootUnwrapCache(async () => {
    const preparedCandidates = await store.prepareHostedCryptoDomainRootCandidates({
      prisma: tx.prisma, userId,
    });
    for (const domain of ["control", "device", "ingress"] as const) {
      const input = { domain, preparedCandidates, prisma: tx.prisma, reason: "test.maximum", userId };
      const first = await store.prepareHostedDomainRootForWeb(input);
      expect(await store.prepareHostedDomainRootForWeb(input)).toEqual(first);
    }
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]!.slice(1)).toEqual([userId, ["control", "device", "ingress", "runtime"], 4]);
    expect(decryptMetrics.calls).toHaveLength(3);
    expect([encryptCalls.length, signCalls.length]).toEqual(signingBefore);
  });
  expect(decryptMetrics.returnedPlaintexts.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true);
  query.mockClear();
  await expect(store.prepareHostedCryptoDomainRootCandidates({
    domains: [], prisma: tx.prisma, userId,
  })).resolves.toEqual(new Map());
  expect(query).not.toHaveBeenCalled();
});

test("active-root snapshot is bounded to requested domains and preserves rotation revalidation", async () => {
  const { tx, decryptMetrics } = await createHostedWebCryptoTransactionFixture();
  const store = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );
  const userId = "member-test-snapshot-rotation";
  for (const domain of ["control", "device", "ingress", "runtime"] as const) {
    await store.provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain, prisma: tx.prisma, reason: "test.seed", userId,
    });
  }
  const query = vi.spyOn(tx.prisma, "$queryRaw");
  const preparedCandidates = await store.prepareHostedCryptoDomainRootCandidates({
    domains: ["control", "control", "ingress"], prisma: tx.prisma, userId,
  });
  expect(query).toHaveBeenCalledOnce();
  const snapshotQuery = query.mock.calls[0]!;
  expect(snapshotQuery.slice(1)).toEqual([userId, ["control", "ingress"], 2]);
  expect((snapshotQuery[0] as TemplateStringsArray).join("?")).toContain(
    "domain = ANY(?::hosted_crypto_domain[])",
  );
  expect(preparedCandidates.size).toBe(0);
  const original = tx.persistedEnvelopes.find((root) => root.domain === "control")!;
  // Replace the fixture's active row; the preparation snapshot retains the old envelope.
  tx.persistedEnvelopes.splice(tx.persistedEnvelopes.indexOf(original), 1);
  const winner = await store.provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control", prisma: tx.prisma, reason: "test.rotate", userId,
  });
  await runWithHostedDomainRootUnwrapCache(async () => {
    query.mockClear();
    const prepared = await store.prepareHostedDomainRootForWeb({
      domain: "control", preparedCandidates, prisma: tx.prisma, reason: "test.snapshot", userId,
    });
    expect(prepared.rootKeyId).toBe(original.rootKeyId);
    expect(query).not.toHaveBeenCalled();
    expect(decryptMetrics.calls).toHaveLength(1);
    await expect(store.revalidatePreparedHostedDomainRootForWebTx({
      prepared, tx: tx.prisma,
    })).rejects.toBeInstanceOf(store.HostedDomainRootPreparationMismatchError);
    expect(decryptMetrics.calls).toHaveLength(1);
  });
  await runWithHostedDomainRootUnwrapCache(async () => {
    const prepared = await store.prepareHostedDomainRootForWeb({
      domain: "control", prisma: tx.prisma, reason: "test.fresh", userId,
    });
    expect(prepared.rootKeyId).toBe(winner.rootKeyId);
    await expect(store.revalidatePreparedHostedDomainRootForWebTx({
      prepared, tx: tx.prisma,
    })).resolves.toMatchObject({ rootKeyId: winner.rootKeyId });
  });
  expect(decryptMetrics.returnedPlaintexts.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true);
});

test.each(["member", "domain", "signature"] as const)(
  "snapshot preparation rejects invalid %s before KMS",
  async (invalid) => {
    const { tx, decryptMetrics } = await createHostedWebCryptoTransactionFixture();
    const store = await import("../src/lib/hosted-crypto/domain-root-store");
    const { runWithHostedDomainRootUnwrapCache } = await import(
      "../src/lib/hosted-crypto/domain-root-unwrap-cache"
    );
    const userId = "member-test-snapshot-invalid";
    await store.provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain: "control", prisma: tx.prisma, reason: "test.seed", userId,
    });
    const envelope = tx.persistedEnvelopes[0]!;
    const preparedCandidates = await store.prepareHostedCryptoDomainRootCandidates({
      domains: ["control"], prisma: tx.prisma, userId,
    });
    if (invalid === "signature") {
      envelope.authoritySignature.signature = "AA";
    } else if (invalid === "domain") {
      envelope.domain = "ingress";
    }
    await runWithHostedDomainRootUnwrapCache(async () => {
      await expect(store.prepareHostedDomainRootForWeb({
        domain: "control", preparedCandidates, prisma: tx.prisma, reason: "test.invalid",
        userId: invalid === "member" ? "member-test-another-snapshot" : userId,
      })).rejects.toThrow();
      expect(decryptMetrics.calls).toHaveLength(0);
    });
  },
);

test("the prepared Web root token rejects an exact winner drift", async () => {
  const { tx } = await createHostedWebCryptoTransactionFixture();
  const {
    HostedDomainRootPreparationMismatchError,
    prepareHostedDomainRootForWeb,
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    revalidatePreparedHostedDomainRootForWebTx,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );
  const userId = "member-test-prepared-web-root-drift";

  await runWithHostedDomainRootUnwrapCache(async () => {
    const prepared = await prepareHostedDomainRootForWeb({
      domain: "control",
      prisma: tx.prisma,
      reason: "test.prepared-web-root-drift",
      userId,
    });
    const winner = await provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain: "control",
      prisma: tx.prisma,
      reason: "test.prepared-web-root-winner",
      userId,
    });
    assert.notEqual(winner.rootKeyId, prepared.rootKeyId);
    await expect(revalidatePreparedHostedDomainRootForWebTx({
      prepared,
      tx: tx.prisma as Prisma.TransactionClient,
    })).rejects.toBeInstanceOf(HostedDomainRootPreparationMismatchError);
  });
});

test("nested domain root cache scopes reuse the transaction-owned cache", async () => {
  const {
    getHostedDomainRootUnwrapCache,
    runWithHostedDomainRootUnwrapCache,
  } = await import("../src/lib/hosted-crypto/domain-root-unwrap-cache");
  let outerCache: ReturnType<typeof getHostedDomainRootUnwrapCache> = undefined;
  let nestedCache: ReturnType<typeof getHostedDomainRootUnwrapCache> = undefined;
  let resumedOuterCache: ReturnType<typeof getHostedDomainRootUnwrapCache> =
    undefined;

  await runWithHostedDomainRootUnwrapCache(async () => {
    outerCache = getHostedDomainRootUnwrapCache();
    await runWithHostedDomainRootUnwrapCache(async () => {
      nestedCache = getHostedDomainRootUnwrapCache();
    });
    resumedOuterCache = getHostedDomainRootUnwrapCache();
  });

  assert.ok(outerCache);
  assert.equal(nestedCache, outerCache);
  assert.equal(resumedOuterCache, outerCache);
  assert.equal(getHostedDomainRootUnwrapCache(), undefined);
});

test("fresh domain root cache scopes isolate retry aliases and wipe only the child", async () => {
  const {
    getHostedDomainRootUnwrapCache,
    runWithFreshHostedDomainRootUnwrapCache,
    runWithHostedDomainRootUnwrapCache,
  } = await import("../src/lib/hosted-crypto/domain-root-unwrap-cache");
  const outerRootKey = Uint8Array.from({ length: 32 }, () => 7);
  const childRootKey = Uint8Array.from({ length: 32 }, () => 9);
  let outerCache: ReturnType<typeof getHostedDomainRootUnwrapCache> = undefined;
  let childCache: ReturnType<typeof getHostedDomainRootUnwrapCache> = undefined;
  let resumedOuterCache: ReturnType<typeof getHostedDomainRootUnwrapCache> =
    undefined;

  await runWithHostedDomainRootUnwrapCache(async () => {
    outerCache = getHostedDomainRootUnwrapCache();
    assert.ok(outerCache);
    outerCache.set("outer", Promise.resolve({
      envelope: {} as never,
      rootKey: outerRootKey,
    }));

    await runWithFreshHostedDomainRootUnwrapCache(async () => {
      childCache = getHostedDomainRootUnwrapCache();
      assert.ok(childCache);
      childCache.set("child", Promise.resolve({
        envelope: {} as never,
        rootKey: childRootKey,
      }));
    });

    resumedOuterCache = getHostedDomainRootUnwrapCache();
    assert.equal(resumedOuterCache, outerCache);
    assert.notEqual(childCache, outerCache);
    assert.deepEqual([...childRootKey], Array.from({ length: 32 }, () => 0));
    assert.deepEqual([...outerRootKey], Array.from({ length: 32 }, () => 7));
  });

  assert.deepEqual([...outerRootKey], Array.from({ length: 32 }, () => 0));
  assert.equal(getHostedDomainRootUnwrapCache(), undefined);
});

test("scoped domain root cache does not cache failed unwraps", async () => {
  const { tx } = await createHostedWebCryptoTransactionFixture();
  const {
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    unwrapHostedDomainRootForWeb,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );

  await runWithHostedDomainRootUnwrapCache(async () => {
    await expect(unwrapHostedDomainRootForWeb({
      domain: "control",
      prisma: tx.prisma,
      userId: "member-test-retry",
    })).rejects.toThrow();

    await provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain: "control",
      prisma: tx.prisma,
      reason: "test.provision",
      userId: "member-test-retry",
    });

    const retried = await unwrapHostedDomainRootForWeb({
      domain: "control",
      prisma: tx.prisma,
      userId: "member-test-retry",
    });
    assert.ok(retried.rootKey.some((byte) => byte !== 0));
  });
});

test("webhook preflight retains a failed unwrap through the following transaction only", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const {
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
    unwrapHostedDomainRootForWeb,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const {
    runHostedOnboardingWebhookTransaction,
    warmHostedLinqMailboxPayloadRoot,
  } = await import("../src/lib/hosted-onboarding/webhook-service");
  const { parseHostedLinqWebhookEvent } = await import(
    "../src/lib/hosted-onboarding/linq"
  );

  for (const domain of ["control", "device", "ingress", "runtime"] as const) {
    await provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain,
      prisma: tx.prisma,
      reason: "test.provision",
      userId: "member-test-webhook-preflight",
    });
  }

  resetLocalKmsDecryptMetrics(decryptMetrics, { failAtCall: 1 });
  let transactionStarted = false;
  // This fixture supplies the exact raw-query and transaction surface used by
  // the composition under test; the assertion is confined to that boundary.
  const prisma = Object.assign(tx.prisma, {
    $transaction: async <T>(
      callback: (transaction: Prisma.TransactionClient) => Promise<T>,
    ): Promise<T> => {
      transactionStarted = true;
      expect(decryptMetrics.calls).toHaveLength(1);
      return callback(tx.prisma);
    },
    hostedMember: {
      findUnique: async () => ({
        accountGroupMemberships: [],
        billingStatus: HostedBillingStatus.active,
        suspendedAt: null,
        threadContainer: null,
      }),
    },
  });
  const event = parseHostedLinqWebhookEvent(JSON.stringify({
    api_version: "v3",
    created_at: "2026-07-26T12:00:00.000Z",
    data: {
      chat: {
        id: "chat-webhook-preflight",
        is_group: true,
        owner_handle: {
          handle: "+15550000000",
          id: "owner-webhook-preflight",
          is_me: true,
          service: "sms",
        },
      },
      direction: "inbound",
      id: "message-webhook-preflight",
      is_from_me: false,
      parts: [{ type: "text", value: "hello" }],
      sender_handle: {
        handle: "+15555550123",
        id: "sender-webhook-preflight",
        service: "sms",
      },
      sent_at: "2026-07-26T12:00:00.000Z",
      service: "sms",
    },
    event_id: "event-webhook-preflight",
    event_type: "message.received",
    webhook_version: "2026-02-03",
  }));

  await expect(runHostedOnboardingWebhookTransaction(
    // @ts-expect-error - this integration fixture implements the exact Prisma
    // transaction and delegates exercised by the composition under test.
    prisma,
    async (transaction) => {
      await unwrapHostedDomainRootForWeb({
        domain: "ingress",
        prisma: transaction,
        userId: "member-test-webhook-preflight",
      });
      return "unexpected";
    },
    () => warmHostedLinqMailboxPayloadRoot({
      event,
      prisma,
      threadRoute: {
        containerMemberId: "member-test-webhook-preflight",
      },
    }),
  )).rejects.toThrow("Test KMS decrypt failure.");

  expect(transactionStarted).toBe(true);
  expect(decryptMetrics.calls).toHaveLength(1);

  resetLocalKmsDecryptMetrics(decryptMetrics, { failAtCall: 1 });
  transactionStarted = false;
  await expect(runHostedOnboardingWebhookTransaction(
    // @ts-expect-error - this integration fixture implements the exact Prisma
    // transaction and delegates exercised by the composition under test.
    prisma,
    async () => "branch-without-root",
    () => warmHostedLinqMailboxPayloadRoot({
      event,
      prisma,
      threadRoute: {
        containerMemberId: "member-test-webhook-preflight",
      },
    }),
  )).resolves.toBe("branch-without-root");

  expect(transactionStarted).toBe(true);
  expect(decryptMetrics.calls).toHaveLength(1);
});

test("webhook-style multi-field crypto reuses one unwrap per domain inside the scope", async () => {
  const { tx } = await createHostedWebCryptoTransactionFixture();
  const {
    provisionActiveHostedDomainRootEnvelopeForUserOnly,
  } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithHostedDomainRootUnwrapCache } = await import(
    "../src/lib/hosted-crypto/domain-root-unwrap-cache"
  );

  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control",
    prisma: tx.prisma,
    reason: "test.provision",
    userId: "member-test-fields",
  });

  const counting = createEnvelopeReadCountingClient(tx.prisma);
  await runWithHostedDomainRootUnwrapCache(async () => {
    const ciphertexts = await Promise.all([
      encryptHostedWebNullableString({
        field: "hosted-member-identity.phone-number",
        memberId: "member-test-fields",
        prisma: counting.client,
        value: "redacted-phone-token",
      }),
      encryptHostedWebNullableString({
        field: "hosted-member-routing.linq-chat-id",
        memberId: "member-test-fields",
        prisma: counting.client,
        value: "redacted-chat-token",
      }),
    ]);
    const readsAfterSeals = counting.readCount();
    assert.equal(readsAfterSeals, 1);

    await expect(decryptHostedWebNullableString({
      field: "hosted-member-identity.phone-number",
      memberId: "member-test-fields",
      prisma: counting.client,
      value: ciphertexts[0],
    })).resolves.toBe("redacted-phone-token");
    await expect(decryptHostedWebNullableString({
      field: "hosted-member-routing.linq-chat-id",
      memberId: "member-test-fields",
      prisma: counting.client,
      value: ciphertexts[1],
    })).resolves.toBe("redacted-chat-token");
    // The active-root entry aliases its concrete rootKeyId, so later opens
    // reuse the same unwrap without weakening per-call key copies.
    assert.equal(counting.readCount(), readsAfterSeals);
  });
});

test("prepared secure-box opening uses only the exact request-scoped root", async () => {
  setHostedSecureBoxStringTestCodecForTests(null);
  const {
    getHostedDomainRootUnwrapCache,
    runWithHostedDomainRootUnwrapCache,
  } = await import("../src/lib/hosted-crypto/domain-root-unwrap-cache");
  const userId = "member-test-prepared-open";
  const rootKeyId = "udrk:control:prepared-open";
  const rootKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
  const cachedRootKey = Uint8Array.from(rootKey);
  const scope = "hosted-pending-group-setup:payload:v1";
  const aad = {
    field: "payload_encrypted",
    purpose: "pending-group-setup",
    rowId: "hpgs_prepared_open",
    table: "hosted_pending_group_setup",
  } as const;
  const cachedEnvelope: HostedDomainRootKeyEnvelopeV1 = {
    authoritySignature: {
      alg: "GCP-KMS-ML-DSA-65",
      keyVersionName: "test-key-version",
      signedAt: "2026-08-10T18:00:00.000Z",
      signature: "test-signature",
    },
    createdAt: "2026-08-10T18:00:00.000Z",
    domain: "control",
    generation: 1,
    rootKeyId,
    schema: HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA,
    updatedAt: "2026-08-10T18:00:00.000Z",
    userId,
    wraps: [],
  };
  const ciphertext = serializeHostedSecureBoxEnvelope(
    await sealHostedSecureBox({
      aad: buildHostedSecureBoxAad({
        ...aad,
        domain: "control",
        lane: "hosted-member-private-field",
        scope,
        userId,
      }),
      domain: "control",
      lane: "hosted-member-private-field",
      plaintext: new TextEncoder().encode("authenticated plaintext"),
      rootKey,
      rootKeyId,
      scope,
    }),
  );

  await runWithHostedDomainRootUnwrapCache(async () => {
    const cache = getHostedDomainRootUnwrapCache();
    assert.ok(cache);
    cache.set(`${userId}|control|${rootKeyId}`, Promise.resolve({
      envelope: cachedEnvelope,
      rootKey: cachedRootKey,
    }));

    await expect(openHostedUserSecureBoxStringFromPreparedRoot({
      aad,
      lane: "hosted-member-private-field",
      preparedRootKeyId: rootKeyId,
      scope,
      userId,
      value: ciphertext,
    })).resolves.toBe("authenticated plaintext");
    expect([...cachedRootKey]).toEqual([...rootKey]);
  });

  expect([...cachedRootKey]).toEqual(Array.from({ length: 32 }, () => 0));
});

test("batch private-field sealing unwraps once and preserves member-bound AAD", async () => {
  const { tx } = await createHostedWebCryptoTransactionFixture();
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const memberId = "member-test-address-book-batch";
  const scope = "hosted-address-book-advisory-name:v1";
  const entries = [
    {
      aad: {
        field: "advisory_name",
        purpose: "hosted-address-book-advisory-name",
        rowId: "1:phone-token-a",
        table: "hosted_address_book_contact",
      },
      scope,
      value: "Alex R.",
    },
    {
      aad: {
        field: "advisory_name",
        purpose: "hosted-address-book-advisory-name",
        rowId: "1:phone-token-b",
        table: "hosted_address_book_contact",
      },
      scope,
      value: "Sam K.",
    },
  ] as const;
  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control",
    prisma: tx.prisma,
    reason: "test.address-book-batch",
    userId: memberId,
  });
  const counting = createEnvelopeReadCountingClient(tx.prisma);
  const prisma = Object.assign(counting.client, {
    hostedUserCryptoEnvelope: {
      findMany: createBatchEnvelopeFindMany(tx),
    },
  });

  const sealed = await sealHostedUserSecureBoxStrings({
    entries,
    lane: "hosted-member-private-field",
    prisma,
    userId: memberId,
  });

  assert.equal(sealed.length, 2);
  assert.equal(counting.readCount(), 1);
  await expect(openHostedUserSecureBoxStrings({
    entries: entries.map((entry, index) => ({
      aad: entry.aad,
      scope: entry.scope,
      userId: memberId,
      value: sealed[index],
    })),
    lane: "hosted-member-private-field",
    prisma,
  })).resolves.toEqual(["Alex R.", "Sam K."]);

  await expect(openHostedUserSecureBoxStrings({
    entries: [{
      aad: { ...entries[0].aad, rowId: "1:different-phone-token" },
      scope,
      userId: memberId,
      value: sealed[0],
    }],
    lane: "hosted-member-private-field",
    prisma,
  })).rejects.toThrow();
  await expect(openHostedUserSecureBoxStrings({
    entries: [{
      aad: entries[0].aad,
      scope,
      userId: "different-member",
      value: sealed[0],
    }],
    lane: "hosted-member-private-field",
    prisma,
  })).rejects.toThrow();
});

test("batch secure-box opening drains all work and preserves the first observed failure", async () => {
  const { decryptMetrics, tx } = await createHostedWebCryptoTransactionFixture();
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const memberId = "member-test-first-observed-batch-failure";
  const scope = "hosted-address-book-advisory-name:v1";
  const entries = [
    {
      aad: {
        field: "advisory_name",
        purpose: "hosted-address-book-advisory-name",
        rowId: "1:first-observed-a",
        table: "hosted_address_book_contact",
      },
      scope,
      value: "First",
    },
    {
      aad: {
        field: "advisory_name",
        purpose: "hosted-address-book-advisory-name",
        rowId: "1:first-observed-b",
        table: "hosted_address_book_contact",
      },
      scope,
      value: "Second",
    },
  ] as const;
  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control",
    prisma: tx.prisma,
    reason: "test.first-observed-batch-failure",
    userId: memberId,
  });
  const prisma = Object.assign(tx.prisma, {
    hostedUserCryptoEnvelope: {
      findMany: createBatchEnvelopeFindMany(tx),
    },
  });
  const sealed = await sealHostedUserSecureBoxStrings({
    entries,
    lane: "hosted-member-private-field",
    prisma,
    userId: memberId,
  });

  const firstObservedFailure = new Error("first observed secure-box failure");
  const laterFailure = new Error("later secure-box failure");
  let activeOpens = 0;
  let decryptCalls = 0;
  let releaseLaterFailure!: () => void;
  const laterFailureGate = new Promise<void>((resolve) => {
    releaseLaterFailure = resolve;
  });
  vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async () => {
    decryptCalls += 1;
    activeOpens += 1;
    try {
      if (decryptCalls === 1) {
        await laterFailureGate;
        throw laterFailure;
      }
      throw firstObservedFailure;
    } finally {
      activeOpens -= 1;
    }
  });

  let returned = false;
  const opened = openHostedUserSecureBoxStrings({
    entries: entries.map((entry, index) => ({
      aad: entry.aad,
      scope: entry.scope,
      userId: memberId,
      value: sealed[index],
    })),
    lane: "hosted-member-private-field",
    prisma,
  }).finally(() => {
    returned = true;
  });

  await vi.waitFor(() => expect(decryptCalls).toBe(2));
  await Promise.resolve();
  expect(returned).toBe(false);
  expect(activeOpens).toBe(1);
  releaseLaterFailure();
  await expect(opened).rejects.toBe(firstObservedFailure);
  expect(activeOpens).toBe(0);
  expect(decryptMetrics.activeCount).toBe(0);
  expect(decryptMetrics.returnedPlaintexts.every((plaintext) =>
    plaintext.every((byte) => byte === 0)
  )).toBe(true);
});

function createEnvelopeReadCountingClient(
  base: HostedCryptoTestTransaction["prisma"],
): { client: HostedCryptoTestTransaction["prisma"]; readCount: () => number } {
  let reads = 0;
  const client = {
    ...base,
    $queryRaw: async (...args: Parameters<typeof base.$queryRaw>) => {
      reads += 1;
      return base.$queryRaw(...args);
    },
  };
  return {
    client: client as HostedCryptoTestTransaction["prisma"],
    readCount: () => reads,
  };
}

test("hosted member identity upsert keeps private-field crypto inside the caller transaction", async () => {
  const { encryptCalls, signCalls, tx } = await createHostedWebCryptoTransactionFixture(
    createHostedMemberIdentityTransaction,
  );
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const { upsertHostedMemberIdentity } = await import(
    "../src/lib/hosted-onboarding/hosted-member-identity-store"
  );

  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control",
    prisma: tx.prisma,
    reason: "test.provision",
    userId: "member-test-upsert",
  });

  await expect(upsertHostedMemberIdentity({
    maskedPhoneNumberHint: "redacted-phone-hint",
    memberId: "member-test-upsert",
    phoneLookupKey: "hbidx:phone:v1:test",
    phoneNumber: "redacted-phone-token",
    phoneNumberVerifiedAt: null,
    prisma: tx.prisma,

    signupPhoneNumber: "redacted-phone-token",
  })).resolves.toMatchObject({
    memberId: "member-test-upsert",
    phoneNumber: "redacted-phone-token",
    signupPhoneNumber: "redacted-phone-token",
  });

  assert.equal(tx.persistedEnvelopes.length, 1);
  assert.equal(tx.persistedEnvelopes[0]?.domain, "control");
  assert.equal(tx.persistedEnvelopes[0]?.userId, "member-test-upsert");
  assert.equal(encryptCalls.length, 1);
  assert.equal(signCalls.length, 1);
});


test.each([false, true])("phone channel welcome prepares real routing and mailbox crypto before its transaction (quota full: %s)", async (quotaFull) => {
  const { tx, decryptMetrics } = await createHostedWebCryptoTransactionFixture();
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithFreshHostedDomainRootUnwrapCache, areHostedDomainRootProviderCallsDisabled } = await import("../src/lib/hosted-crypto/domain-root-unwrap-cache");
  const { ensureHostedMemberChannelWelcome } = await import("../src/lib/hosted-onboarding/channel-welcome");
  const { createHostedPhoneLookupKey } = await import("../src/lib/hosted-onboarding/contact-privacy");
  const { encryptHostedLinqLinePhoneNumber } = await import("../src/lib/hosted-onboarding/linq-line-phone-codec");
  const memberId = "member-test-channel-root-preparation";
  const phone = "+15550001001";
  const line = "+15550001002";
  for (const domain of ["control", "ingress"] as const) {
    await provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain, prisma: tx.prisma, userId: memberId, reason: "test.channel-root",
    });
  }
  const identity = await buildHostedMemberIdentityPrivateColumns({
    memberId, phoneNumber: phone, prisma: tx.prisma,
    signupPhoneNumber: null,
  });
  const member = {
    id: memberId, billingStatus: HostedBillingStatus.active, suspendedAt: null,
    createdAt: new Date(), updatedAt: new Date(), billingRef: null, emailAuthorization: null,
    routing: null, threadContainer: null, accountGroupMemberships: [],
    identity: { ...identity, memberId, phoneLookupKey: createHostedPhoneLookupKey(phone), phoneNumberVerifiedAt: new Date() },
  };
  const routingWrite = vi.fn(async (_input: { create: { linqRecipientPhoneEncrypted: string } }) => {
    expect(areHostedDomainRootProviderCallsDisabled()).toBe(true);
    return {};
  });
  const claimQuota = vi.fn(async () => ({ count: 1 }));
  const readEnvelope = tx.prisma.$queryRaw.bind(tx.prisma);
  let mailboxCiphertext: string | null = null;
  let kmsBeforeTransaction = -1;
  // Keep the real root-store, cache, member decryption, route writer and mailbox
  // encryption. Only SQL persistence and the existing fixture's KMS are synthetic.
  const prisma = Object.assign(tx.prisma, {
    hostedMember: { findUnique: vi.fn(async () => member) },
    hostedMemberRouting: { findUnique: vi.fn(async () => null), groupBy: vi.fn(async () => []), upsert: routingWrite },
    hostedThreadRoute: { groupBy: vi.fn(async () => []) },
    hostedMailboxItem: { findUnique: vi.fn(async () => null) },
    hostedWorkspace: {
      findUnique: vi.fn(async () => null),
      createMany: vi.fn(async () => ({ count: 0 })),
      upsert: vi.fn(async () => ({})),
    },
    hostedLinqLine: {
      findMany: vi.fn(async () => [{ phoneNumberLookupKey: createHostedPhoneLookupKey(line),
        phoneNumberEncrypted: encryptHostedLinqLinePhoneNumber(line), phoneNumberHint: "*** test",
        assignmentWeight: 100, maxNewConversationsPerDay: 1,
        proactiveConversationCount: quotaFull ? 1 : 0,
        proactiveConversationDayUtc: new Date(new Date().toISOString().slice(0, 10)) }]),
      updateMany: claimQuota,
    },
    $queryRaw: async (...args: Parameters<Prisma.TransactionClient["$queryRaw"]>) => {
      const query = args[0] as TemplateStringsArray;
      const sql = Array.isArray(query) ? query.join("?") : "";
      if (sql.includes("INSERT INTO hosted_mailbox_lane_counter")) return [{ causalSeq: 1n, laneSeq: 1n }];
      if (sql.includes("INSERT INTO hosted_mailbox_item")) {
        expect(areHostedDomainRootProviderCallsDisabled()).toBe(true);
        mailboxCiphertext = String(args[12]);
        // Stop at the external persistence boundary after real mailbox encryption.
        throw new Error("synthetic mailbox persistence unavailable");
      }
      return readEnvelope(...args);
    },
    $transaction: async (run: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
      kmsBeforeTransaction = decryptMetrics.calls.length;
      try {
        return await run(prisma);
      } finally {
        expect(decryptMetrics.calls.length).toBe(kmsBeforeTransaction);
      }
    },
  });
  decryptMetrics.calls.length = 0;
  await runWithFreshHostedDomainRootUnwrapCache(async () => {
    const run = ensureHostedMemberChannelWelcome({ channel: "linq", memberId, prisma: prisma as never });
    if (quotaFull) {
      await expect(run).resolves.toBeUndefined();
      expect(claimQuota).not.toHaveBeenCalled();
      expect(mailboxCiphertext).toBeNull();
    } else {
      await expect(run).rejects.toThrow("synthetic mailbox persistence unavailable");
      expect(claimQuota).toHaveBeenCalledOnce();
      expect(parseSerializedHostedSecureBoxEnvelope(String(mailboxCiphertext)).domain).toBe("ingress");
    }
    expect(routingWrite).toHaveBeenCalledOnce();
    expect(parseSerializedHostedSecureBoxEnvelope(routingWrite.mock.calls[0]![0].create.linqRecipientPhoneEncrypted).domain)
      .toBe("control");
    expect(kmsBeforeTransaction).toBe(2);
  });
});

test("established phone welcome skips the full snapshot and KMS work that previously blocked page auth", async () => {
  const { tx, decryptMetrics } = await createHostedWebCryptoTransactionFixture();
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import("../src/lib/hosted-crypto/domain-root-store");
  const { runWithFreshHostedDomainRootUnwrapCache } = await import("../src/lib/hosted-crypto/domain-root-unwrap-cache");
  const { ensureHostedMemberChannelWelcome } = await import("../src/lib/hosted-onboarding/channel-welcome");
  const { ensureHostedMemberPhoneWelcome } = await import("../src/lib/hosted-onboarding/phone-welcome");
  const memberId = "member-established-phone-preflight";
  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "control", prisma: tx.prisma, userId: memberId, reason: "test.phone-preflight",
  });
  const identity = await buildHostedMemberIdentityPrivateColumns({
    memberId, phoneNumber: "+15550001001", prisma: tx.prisma,
    signupPhoneNumber: null,
  });
  const routing = await buildHostedMemberRoutingPrivateColumns({
    memberId, linqChatId: "synthetic-established-chat", linqRecipientPhone: "+15550001002",
    pendingLinqChatId: null, pendingLinqParticipantContact: null,
    pendingLinqRecipientPhone: null, prisma: tx.prisma, telegramThreadId: null, telegramUserId: null,
  });
  const snapshotRead = vi.fn(async () => ({
    id: memberId, billingStatus: HostedBillingStatus.active, suspendedAt: null,
    createdAt: new Date(), updatedAt: new Date(), billingRef: null, emailAuthorization: null,
    identity: { ...identity, memberId, phoneLookupKey: "synthetic-phone-lookup", phoneNumberVerifiedAt: new Date() },
    routing: { ...routing, memberId, linqChatLookupKey: "synthetic-chat-lookup" },
  }));
  const candidateRead = vi.fn(async () => null);
  const prisma = Object.assign(tx.prisma, {
    hostedMember: { findUnique: snapshotRead, findFirst: candidateRead },
  });

  resetLocalKmsDecryptMetrics(decryptMetrics);
  await runWithFreshHostedDomainRootUnwrapCache(() =>
    ensureHostedMemberChannelWelcome({ channel: "linq", memberId, prisma: prisma as never }));
  expect(snapshotRead).toHaveBeenCalledOnce();
  expect(decryptMetrics.calls.length).toBeGreaterThan(0);

  snapshotRead.mockClear();
  resetLocalKmsDecryptMetrics(decryptMetrics, { failAtCall: 1 });
  await runWithFreshHostedDomainRootUnwrapCache(() =>
    ensureHostedMemberPhoneWelcome({ memberId, prisma: prisma as never }));
  expect(candidateRead).toHaveBeenCalledOnce();
  expect(snapshotRead).not.toHaveBeenCalled();
  expect(decryptMetrics.calls).toHaveLength(0);
});

async function createHostedWebCryptoTransactionFixture(
  createTransaction: () => HostedCryptoTestTransaction = createCapturingTransaction,
): Promise<{
  decryptMetrics: LocalKmsDecryptMetrics;
  encryptCalls: GcpKmsEncryptInput[];
  signCalls: GcpKmsAsymmetricSignInput[];
  tx: HostedCryptoTestTransaction;
}> {
  setHostedSecureBoxStringTestCodecForTests(null);
  const signer = await generateAuthoritySigningKeyPair();
  const cloudflareRecipient = await generateKemKeyPair();
  const decryptMetrics = createLocalKmsDecryptMetrics();
  const encryptCalls: GcpKmsEncryptInput[] = [];
  const signCalls: GcpKmsAsymmetricSignInput[] = [];
  gcpKmsMock.client = createLocalKmsClient({
    decryptMetrics,
    encryptCalls,
    signCalls,
    signer: signer.privateKey,
  });
  stubHostedCryptoEnv({
    cloudflarePublicJwk: cloudflareRecipient.publicJwk,
    signerPublicKeyPem: signer.publicKeyPem,
  });

  return {
    decryptMetrics,
    encryptCalls,
    signCalls,
    tx: createTransaction(),
  };
}

function createHostedRuntimeDeviceSecretRecord(input: {
  accessTokenEncrypted: string;
  connectionId: string;
  externalAccountIdEncrypted: string;
  refreshTokenEncrypted: string;
  tokenVersion: number;
  userId: string;
}): HostedConnectionRecord {
  const createdAt = new Date("2026-08-11T12:00:00.000Z");
  return {
    accessTokenEncrypted: input.accessTokenEncrypted,
    accessTokenExpiresAt: new Date("2026-08-12T00:00:00.000Z"),
    connectedAt: createdAt,
    createdAt,
    credentialKind: "oauth_tokens",
    credentialMetadataJson: {},
    displayName: "Junction",
    externalAccountIdEncrypted: input.externalAccountIdEncrypted,
    id: input.connectionId,
    keyVersion: "hosted-device-secure-box:v1",
    lastErrorCode: null,
    lastErrorMessage: null,
    lastSyncCompletedAt: null,
    lastSyncErrorAt: null,
    lastSyncStartedAt: null,
    lastWebhookAt: null,
    metadataJson: {},
    nextReconcileAt: null,
    provider: "junction",
    providerAccountBlindIndex: `blind-${input.connectionId}`,

    providerConfigKey: null,
    refreshLeaseExpiresAt: null,
    refreshLeaseOwner: null,
    refreshLeaseTokenVersion: null,
    refreshTokenEncrypted: input.refreshTokenEncrypted,
    scopesJson: [],
    setupExpiresAt: null,
    setupPhase: null,
    status: "active",
    tokenVersion: input.tokenVersion,
    updatedAt: createdAt,
    userId: input.userId,
  };
}

async function createBatchPrivateFieldRecords(input: {
  memberIds: readonly string[];
  tx: HostedCryptoTestTransaction;
}) {
  const { provisionActiveHostedDomainRootEnvelopeForUserOnly } = await import(
    "../src/lib/hosted-crypto/domain-root-store"
  );
  const emailRecords = [] as Array<{
    memberId: string;
    verifiedEmailAddressEncrypted: string | null;
    verifiedEmailLookupKey: string;
    verifiedEmailVerifiedAt: Date;
  }>;
  const identityRecords = [] as Array<{
    memberId: string;
    phoneNumberEncrypted: string | null;
  }>;
  for (const [index, memberId] of input.memberIds.entries()) {
    await provisionActiveHostedDomainRootEnvelopeForUserOnly({
      domain: "control",
      prisma: input.tx.prisma,
      reason: "test.batch-provision",
      userId: memberId,
    });
    emailRecords.push({
      memberId,
      verifiedEmailAddressEncrypted: await encryptHostedWebNullableString({
        field: "hosted-member-email-authorization.verified-email",
        memberId,
        prisma: input.tx.prisma,
        value: `member-${index + 1}@example.test`,
      }),
      verifiedEmailLookupKey: `email-lookup-${index + 1}`,
      verifiedEmailVerifiedAt: new Date("2026-07-15T12:00:00.000Z"),
    });
    identityRecords.push({
      memberId,
      phoneNumberEncrypted: await encryptHostedWebNullableString({
        field: "hosted-member-identity.phone-number",
        memberId,
        prisma: input.tx.prisma,
        value: `+12125550${String(index + 1).padStart(3, "0")}`,
      }),
    });
  }
  return { emailRecords, identityRecords };
}

function createBatchEnvelopeFindMany(tx: HostedCryptoTestTransaction) {
  return vi.fn(async (input: {
    where?: {
      OR?: Array<{ domain: string; rootKeyId: string; userId: string }>;
    };
  }) => {
    const requestedKeys = new Set((input.where?.OR ?? []).map((reference) =>
      `${reference.userId}|${reference.domain}|${reference.rootKeyId}`
    ));
    return buildBatchEnvelopeRows(tx).filter((row) =>
      requestedKeys.has(`${row.userId}|${row.domain}|${row.rootKeyId}`)
    );
  });
}

function createSingleTransactionQueryGuard(): {
  peak: () => number;
  run: <Result>(operation: () => Promise<Result>) => Promise<Result>;
} {
  let active = 0;
  let peak = 0;

  return {
    peak: () => peak,
    run: async <Result>(operation: () => Promise<Result>) => {
      if (active !== 0) {
        throw new Error("Concurrent transaction query started.");
      }
      active += 1;
      peak = Math.max(peak, active);
      try {
        await Promise.resolve();
        return await operation();
      } finally {
        active -= 1;
      }
    },
  };
}

function buildBatchEnvelopeRows(tx: HostedCryptoTestTransaction) {
  return tx.persistedEnvelopes.map((envelope) => ({
    domain: envelope.domain,
    id: `row-${envelope.userId}-${envelope.domain}`,
    rootKeyId: envelope.rootKeyId,
    signedEnvelopeJson: envelope,
    status: "active" as const,
    updatedAt: new Date(envelope.updatedAt),
    userId: envelope.userId,
  }));
}

function captureDecodedPlaintexts(): Uint8Array[] {
  const outputs: Uint8Array[] = [];
  vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
    this: TextDecoder,
    input,
    options,
  ) {
    if (input instanceof Uint8Array) {
      outputs.push(input);
    }
    return decodeText.call(this, input, options);
  });
  return outputs;
}

type HostedCryptoTestTransaction = {
  markEnvelopeActive(input: { domain: HostedDomainRootKeyEnvelopeV1["domain"]; userId: string }): void;
  markEnvelopeInactive(input: { domain: HostedDomainRootKeyEnvelopeV1["domain"]; userId: string }): void;
  persistedEnvelopes: HostedDomainRootKeyEnvelopeV1[];
  prisma: Prisma.TransactionClient;
};

function createCapturingTransaction(): HostedCryptoTestTransaction {
  const persistedEnvelopes: HostedDomainRootKeyEnvelopeV1[] = [];
  const inactiveEnvelopeKeys = new Set<string>();
  const rawClient = {
    $executeRaw: async (...args: Parameters<Prisma.TransactionClient["$executeRaw"]>) => {
      capturePersistedEnvelope(args, persistedEnvelopes);
      return 1;
    },
    $queryRaw: async <T = unknown>(
      ...args: Parameters<Prisma.TransactionClient["$queryRaw"]>
    ): Promise<T> => {
      const query = args[0] as TemplateStringsArray | Prisma.Sql;
      const isPrismaSql = !Array.isArray(query) && "sql" in query;
      const sql = isPrismaSql ? query.sql : query.join("?");
      if (sql.includes("hosted_runtime_cutover")) return [{ phase: "legacy" }] as T;
      const values = isPrismaSql ? query.values : args.slice(1);
      const userIds = values.filter((value): value is string =>
        typeof value === "string" && (value.startsWith("member-") || value.startsWith("hbm_")));
      const userId = userIds[0];
      if (sql.includes("domain = ANY(")) {
        const domains = values.find(Array.isArray);
        return persistedEnvelopes
          .filter((candidate) => candidate.userId === userId
            && domains?.includes(candidate.domain)
            && !inactiveEnvelopeKeys.has(createEnvelopeStatusKey(candidate)))
          .map((envelope) => ({
            domain: envelope.domain,
            id: `row-${envelope.domain}`,
            rootKeyId: envelope.rootKeyId,
            signedEnvelopeJson: envelope,
            status: "active",
            updatedAt: envelope.updatedAt,
            userId: envelope.userId,
          })) as T;
      }

      if (sql.includes("HAVING COUNT(DISTINCT domain)")) {
        return userIds.flatMap((candidateUserId) => {
          const domains = new Set(
            persistedEnvelopes
              .filter((candidate) => candidate.userId === candidateUserId)
              .filter((candidate) =>
                !inactiveEnvelopeKeys.has(createEnvelopeStatusKey(candidate))
              )
              .map((candidate) => candidate.domain),
          );
          return domains.size >= 4 ? [{ userId: candidateUserId }] : [];
        }) as T;
      }

      const rootKeyId = values.find((value): value is string =>
        typeof value === "string" && value.startsWith("udrk:"));
      const domain = sql.includes("domain = 'ingress'::hosted_crypto_domain") ? "ingress"
        : values.find((value): value is HostedDomainRootKeyEnvelopeV1["domain"] =>
          value === "control" || value === "device" || value === "ingress" || value === "runtime");
      const envelope = persistedEnvelopes.find((candidate) =>
        candidate.userId === userId
        && candidate.domain === domain
        && (!rootKeyId || candidate.rootKeyId === rootKeyId)
        && !inactiveEnvelopeKeys.has(createEnvelopeStatusKey(candidate)));
      return (envelope
        ? [{
          domain: envelope.domain,
          id: `row-${envelope.domain}`,
          rootKeyId: envelope.rootKeyId,
          signedEnvelopeJson: envelope,
          status: "active",
          updatedAt: envelope.updatedAt,
          userId: envelope.userId,
        }]
        : []) as T;
    },
  };
  // Narrow test double: domain-root-store uses raw helpers for point reads and
  // the attached model delegate for batched envelope reads.
  const prisma = rawClient as Prisma.TransactionClient;
  Object.defineProperty(prisma, "hostedUserCryptoEnvelope", {
    configurable: true,
    value: {
      findMany: async (input: {
        where?: {
          OR?: Array<{ domain: string; rootKeyId: string; userId: string }>;
        };
      }) => {
        const requestedKeys = new Set((input.where?.OR ?? []).map((reference) =>
          `${reference.userId}|${reference.domain}|${reference.rootKeyId}`
        ));
        return persistedEnvelopes
          .filter((envelope) =>
            requestedKeys.has(
              `${envelope.userId}|${envelope.domain}|${envelope.rootKeyId}`,
            )
          )
          .filter((envelope) =>
            !inactiveEnvelopeKeys.has(createEnvelopeStatusKey(envelope))
          )
          .map((envelope) => ({
            domain: envelope.domain,
            id: `row-${envelope.userId}-${envelope.domain}`,
            rootKeyId: envelope.rootKeyId,
            signedEnvelopeJson: envelope,
            status: "active" as const,
            updatedAt: new Date(envelope.updatedAt),
            userId: envelope.userId,
          }));
      },
    },
    writable: true,
  });
  return {
    markEnvelopeActive(input) {
      inactiveEnvelopeKeys.delete(createEnvelopeStatusKey(input));
    },
    markEnvelopeInactive(input) {
      inactiveEnvelopeKeys.add(createEnvelopeStatusKey(input));
    },
    persistedEnvelopes,
    prisma,
  };
}

function createEnvelopeStatusKey(input: {
  domain: HostedDomainRootKeyEnvelopeV1["domain"];
  userId: string;
}): string {
  return `${input.userId}:${input.domain}`;
}

/**
 * Records the ordered KMS and database steps a provisioning call makes, so a
 * test can prove envelope signing happens before `BEGIN` rather than while a
 * connection and the per-domain advisory lock are held.
 */
function createStepRecordingKmsClient(input: {
  client: HostedGcpKmsClient;
  steps: string[];
}): HostedGcpKmsClient {
  return {
    async asymmetricSign(signInput) {
      input.steps.push("kms.asymmetric-sign");
      return input.client.asymmetricSign(signInput);
    },
    async decrypt(decryptInput) {
      input.steps.push("kms.decrypt");
      return input.client.decrypt(decryptInput);
    },
    async macSign(macInput) {
      input.steps.push("kms.mac-sign");
      return input.client.macSign(macInput);
    },
    async encrypt(encryptInput) {
      input.steps.push("kms.encrypt");
      return input.client.encrypt(encryptInput);
    },
  };
}

function createStepRecordingTransaction(steps: string[]): HostedCryptoTestTransaction {
  const tx = createCapturingTransaction();
  const base = {
    $executeRaw: async (...args: Parameters<Prisma.TransactionClient["$executeRaw"]>) => {
      steps.push(describeHostedCryptoSql(args[0]));
      return tx.prisma.$executeRaw(...args);
    },
    $queryRaw: async <T = unknown>(
      ...args: Parameters<Prisma.TransactionClient["$queryRaw"]>
    ): Promise<T> => {
      steps.push(describeHostedCryptoSql(args[0]));
      return tx.prisma.$queryRaw<T>(...args);
    },
  };
  // Narrow test double: domain-root-store only uses Prisma raw query helpers
  // plus the interactive-transaction root here.
  const recorded = base as Prisma.TransactionClient;
  return {
    ...tx,
    prisma: Object.assign(recorded, {
      async $transaction<T>(
        run: (transaction: Prisma.TransactionClient) => Promise<T>,
      ): Promise<T> {
        steps.push("transaction.begin");
        try {
          return await run(recorded);
        } finally {
          steps.push("transaction.commit");
        }
      },
    }),
  };
}

function describeHostedCryptoSql(query: unknown): string {
  const sql = Array.isArray(query) ? query.join(" ") : String(query);
  if (sql.includes("pg_advisory_xact_lock")) {
    return "db.advisory-lock";
  }
  if (sql.includes("INSERT INTO hosted_user_crypto_envelope")) {
    return "db.insert-envelope";
  }
  if (sql.includes("INSERT INTO hosted_user_crypto_audit")) {
    return "db.insert-audit";
  }
  if (sql.includes("domain = ANY(")) {
    return "db.read-active-root-snapshot";
  }
  if (sql.includes("FROM hosted_user_crypto_envelope")) {
    return "db.read-active-envelope";
  }
  return `db.other:${sql}`;
}

function createHostedMemberIdentityTransaction(): HostedCryptoTestTransaction {
  const tx = createCapturingTransaction();
  const hostedMemberIdentity = {
    async upsert(input: {
      create: Prisma.HostedMemberIdentityUncheckedCreateInput;
    }): Promise<HostedMemberIdentity> {
      return buildHostedMemberIdentityRecord(input.create);
    },
  };

  return {
    ...tx,
    prisma: Object.assign(tx.prisma, {
      hostedAuthRecord: { findUnique: async () => null },
      hostedAccountDeletionCleanup: {
        findFirst: async () => null,
      },
      hostedMemberIdentity,
    }),
  };
}


function buildHostedMemberIdentityRecord(
  input: Prisma.HostedMemberIdentityUncheckedCreateInput,
): HostedMemberIdentity {
  const now = new Date("2026-05-02T00:00:00.000Z");
  return {
    createdAt: now,
    linqEmailHandleLookupKey: nullableString(input.linqEmailHandleLookupKey),
    linqEmailHandleEncrypted: null,
    maskedPhoneNumberHint: nullableString(input.maskedPhoneNumberHint),
    memberId: input.memberId,
    phoneLookupKey: nullableString(input.phoneLookupKey),
    phoneNumberEncrypted: nullableString(input.phoneNumberEncrypted),
    phoneNumberVerifiedAt: input.phoneNumberVerifiedAt instanceof Date
      ? input.phoneNumberVerifiedAt
      : null,


    signupPhoneNumberEncrypted: nullableString(input.signupPhoneNumberEncrypted),
    updatedAt: now,


  };
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function capturePersistedEnvelope(
  args: Parameters<Prisma.TransactionClient["$executeRaw"]>,
  persistedEnvelopes: HostedDomainRootKeyEnvelopeV1[],
): void {
  for (const value of args.slice(1)) {
    if (
      typeof value === "string"
      && value.includes("murph.hosted-domain-root-key-envelope.v1")
    ) {
      persistedEnvelopes.push(parseHostedDomainRootKeyEnvelope(JSON.parse(value)));
    }
  }
}

function createLocalKmsClient(input: {
  decryptMetrics?: LocalKmsDecryptMetrics;
  encryptCalls: GcpKmsEncryptInput[];
  operationMetrics?: LocalKmsOperationMetrics;
  signCalls: GcpKmsAsymmetricSignInput[];
  signer: CryptoKey;
}): HostedGcpKmsClient {
  return {
    async asymmetricSign(signInput) {
      input.signCalls.push(signInput);
      beginLocalKmsOperation(input.operationMetrics);
      try {
        expect(signInput.mode).toBe("raw-data");
        const signature = await crypto.subtle.sign(
          "ML-DSA-65",
          input.signer,
          toArrayBuffer(signInput.message),
        );
        return {
          keyVersionName: signInput.keyVersionName,
          signature: Buffer.from(new Uint8Array(signature)).toString("base64"),
        };
      } finally {
        finishLocalKmsOperation(input.operationMetrics);
      }
    },
    async decrypt(decryptInput) {
      const metrics = input.decryptMetrics;
      metrics?.calls.push(decryptInput);
      const callNumber = metrics?.calls.length ?? 0;
      if (metrics) {
        metrics.activeCount += 1;
        metrics.maxConcurrent = Math.max(metrics.maxConcurrent, metrics.activeCount);
      }
      try {
        if (metrics?.yieldBeforeReturn) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        if (metrics && metrics.failAtCall === callNumber) {
          throw new Error("Test KMS decrypt failure.");
        }
        const plaintext = metrics?.invalidPlaintextAtCall === callNumber
          ? new Uint8Array(31).fill(7)
          : Uint8Array.from(Buffer.from(decryptInput.ciphertext, "base64"));
        metrics?.returnedPlaintexts.push(plaintext);
        return { plaintext };
      } finally {
        if (metrics) {
          metrics.activeCount -= 1;
        }
      }
    },
    async macSign(macInput) {
      return {
        keyVersionName: macInput.keyVersionName,
        mac: new Uint8Array(32),
      };
    },
    async encrypt(encryptInput) {
      input.encryptCalls.push(encryptInput);
      beginLocalKmsOperation(input.operationMetrics);
      try {
        if (input.operationMetrics?.yieldBeforeReturn) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        return {
          ciphertext: Buffer.from(encryptInput.plaintext).toString("base64"),
          keyName: encryptInput.keyName,
        };
      } finally {
        finishLocalKmsOperation(input.operationMetrics);
      }
    },
  };
}

interface LocalKmsOperationMetrics {
  activeCount: number;
  callCount: number;
  maxConcurrent: number;
  yieldBeforeReturn: boolean;
}

function createLocalKmsOperationMetrics(): LocalKmsOperationMetrics {
  return {
    activeCount: 0,
    callCount: 0,
    maxConcurrent: 0,
    yieldBeforeReturn: true,
  };
}

function beginLocalKmsOperation(metrics: LocalKmsOperationMetrics | undefined): void {
  if (!metrics) {
    return;
  }
  metrics.activeCount += 1;
  metrics.callCount += 1;
  metrics.maxConcurrent = Math.max(metrics.maxConcurrent, metrics.activeCount);
}

function finishLocalKmsOperation(metrics: LocalKmsOperationMetrics | undefined): void {
  if (metrics) {
    metrics.activeCount -= 1;
  }
}

interface LocalKmsDecryptMetrics {
  activeCount: number;
  calls: GcpKmsDecryptInput[];
  failAtCall: number | null;
  invalidPlaintextAtCall: number | null;
  maxConcurrent: number;
  returnedPlaintexts: Uint8Array[];
  yieldBeforeReturn: boolean;
}

function createLocalKmsDecryptMetrics(): LocalKmsDecryptMetrics {
  return {
    activeCount: 0,
    calls: [],
    failAtCall: null,
    invalidPlaintextAtCall: null,
    maxConcurrent: 0,
    returnedPlaintexts: [],
    yieldBeforeReturn: false,
  };
}

function resetLocalKmsDecryptMetrics(
  metrics: LocalKmsDecryptMetrics,
  input?: {
    failAtCall?: number | null;
    invalidPlaintextAtCall?: number | null;
    yieldBeforeReturn?: boolean;
  },
): void {
  metrics.activeCount = 0;
  metrics.calls.length = 0;
  metrics.failAtCall = input?.failAtCall ?? null;
  metrics.invalidPlaintextAtCall = input?.invalidPlaintextAtCall ?? null;
  metrics.maxConcurrent = 0;
  metrics.returnedPlaintexts.length = 0;
  metrics.yieldBeforeReturn = input?.yieldBeforeReturn ?? false;
}

function createHostedDomainRootReferenceCacheKey(input: {
  domain: string;
  rootKeyId: string;
  userId: string;
}): string {
  return `${input.userId}|${input.domain}|${input.rootKeyId}`;
}

function createDeferredValue<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function restoreHostedSecureBoxTestCodec(): void {
  setHostedSecureBoxStringTestCodecForTests({
    decrypt(input) {
      const decoded = JSON.parse(
        Buffer.from(input.value.replace(/^hsb-test:/u, ""), "base64url").toString("utf8"),
      ) as {
        lane?: string;
        scope?: string;
        userId?: string;
        value?: string;
      };
      if (
        decoded.lane !== input.lane
        || decoded.scope !== input.scope
        || decoded.userId !== input.userId
        || typeof decoded.value !== "string"
      ) {
        throw new Error("Hosted secure-box test codec metadata mismatch.");
      }
      return decoded.value;
    },
    encrypt(input) {
      return `hsb-test:${Buffer.from(JSON.stringify({
        lane: input.lane,
        scope: input.scope,
        userId: input.userId,
        value: input.value,
      }), "utf8").toString("base64url")}`;
    },
  });
}

function stubHostedCryptoEnv(input: {
  authorityKeyVersionName?: string;
  authorityVerifyKeyringJson?: string;
  cloudflarePublicKeyringJson?: string;
  cloudflarePublicJwk: JsonWebKey;
  signerPublicKeyPem: string;
}): void {
  vi.stubEnv("HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID", "cloudflare-automation:v1");
  vi.stubEnv(
    "HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_JWK",
    JSON.stringify(input.cloudflarePublicJwk),
  );
  vi.stubEnv("HOSTED_CRYPTO_ENV", "test");
  vi.stubEnv(
    "HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION",
    input.authorityKeyVersionName ?? AUTHORITY_KEY_VERSION,
  );
  vi.stubEnv(
    "HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM",
    input.signerPublicKeyPem.replace(/\n/gu, "\\n"),
  );
  vi.stubEnv("HOSTED_CRYPTO_GCP_WEB_WRAP_KEY_NAME", WEB_WRAP_KEY_NAME);
  if (input.authorityVerifyKeyringJson) {
    vi.stubEnv(
      "HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON",
      input.authorityVerifyKeyringJson,
    );
  }
  if (input.cloudflarePublicKeyringJson) {
    vi.stubEnv(
      "HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON",
      input.cloudflarePublicKeyringJson,
    );
  }
}

async function generateKemKeyPair(): Promise<{
  publicJwk: JsonWebKey;
}> {
  const keyPair = await webcrypto.subtle.generateKey("ML-KEM-768", true, ["encapsulateBits", "decapsulateBits"]);
  if (!("privateKey" in keyPair)) throw new Error("Expected a key pair.");
  return {
    publicJwk: await webcrypto.subtle.exportKey("jwk", keyPair.publicKey),
  };
}

async function generateAuthoritySigningKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKeyPem: string;
}> {
  const keyPair = await crypto.subtle.generateKey(
    "ML-DSA-65",
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in keyPair)) throw new Error("Expected a key pair.");
  return {
    privateKey: keyPair.privateKey,
    publicKeyPem: toSpkiPem(await crypto.subtle.exportKey("spki", keyPair.publicKey)),
  };
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}

function toSpkiPem(value: ArrayBuffer): string {
  const base64 = Buffer.from(new Uint8Array(value)).toString("base64");
  const lines = base64.match(/.{1,64}/gu) ?? [base64];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join("\n")}\n-----END PUBLIC KEY-----`;
}
