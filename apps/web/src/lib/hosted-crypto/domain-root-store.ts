import type { RuntimeRootRewrapCapability } from "@murphai/cloudflare-hosted-control/runtime-root-rewrap";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { Prisma, type PrismaClient } from "@prisma/client";
import {
  attachHostedDomainRootEnvelopeSignature,
  buildHostedDomainRootEnvelopeSigningPayload,
  buildHostedDomainRootWrapContext,
  createHostedDomainRootKeyId,
  detectHostedAuthorityVerifyPublicKeyAlgorithm,
  findHostedDomainRootWrap,
  generateHostedDomainRootKey,
  getHostedDomainRootEnvelopeBody,
  hostedRecipientPublicMaterial,
  parseHostedDomainRootKeyEnvelope,
  serializeAdditionalAuthenticatedData,
  selectHostedAuthorityVerifyPublicKeyPem,
  verifyHostedDomainRootEnvelopeSignatureWithPublicKey,
  wrapHostedDomainRootKeyForRecipient,
  type HostedCryptoDomain,
  type HostedCryptoEcdhRecipientKind,
  type HostedCryptoKmsRecipientKind,
  type HostedCryptoRecipientKind,
  type HostedDomainRootKeyAuthoritySignatureV1,
  type HostedDomainRootKeyEnvelopeBodyV1,
  type HostedDomainRootKeyEnvelopeV1,
  type HostedDomainRootKeyWrap,
  type HostedRecipientPublicJwk,
  type HostedRecipientWrappedDomainRootKey,
  type HostedGcpKmsWrappedDomainRootKey,
} from "@murphai/runtime-state";

import { getPrisma } from "../prisma";
import { isRecord } from "../primitives";
import {
  areHostedDomainRootProviderCallsDisabled,
  cacheHostedIngressRootKey,
  getHostedDomainRootUnwrapCache,
  readCachedHostedIngressRootKey,
  type CachedUnwrappedHostedDomainRoot,
} from "./domain-root-unwrap-cache";
import {
  getHostedWebCryptoConfig,
  selectActiveHostedCloudflareAutomationRecipient,
  type HostedWebCryptoConfig,
} from "./env";

type HostedCryptoTx = Prisma.TransactionClient;
type HostedCryptoClient = PrismaClient | Prisma.TransactionClient;
type HostedCryptoTransactionRoot = {
  $transaction<T>(fn: (tx: HostedCryptoTx) => Promise<T>): Promise<T>;
};
type HostedCryptoBatchClient = Pick<PrismaClient, "$queryRaw"> & HostedCryptoTransactionRoot;

const ALL_DOMAINS: readonly HostedCryptoDomain[] = ["control", "device", "ingress", "runtime"];
const WEB_UNWRAP_DOMAINS = new Set<HostedCryptoDomain>(["control", "device", "ingress"]);
const WEB_BATCH_UNWRAP_CONCURRENCY = 4;
const HOSTED_RUNTIME_CRYPTO_CONTEXT_CACHE_MAX_AGE_MS = 5 * 60 * 1000;
const HOSTED_RUNTIME_CRYPTO_CONTEXT_POLICY_VERSION = "hosted-runtime-crypto-context-policy:v1";

export class HostedDomainRootEnvelopeUnavailableError extends Error {
  constructor(input: { domain: HostedCryptoDomain }) {
    super(`Hosted ${input.domain} domain root envelope is not available for decrypt.`);
    this.name = "HostedDomainRootEnvelopeUnavailableError";
  }
}

export class HostedCryptoDomainRootCandidateRequiredError extends Error {
  readonly domain: HostedCryptoDomain;

  constructor(input: { domain: HostedCryptoDomain }) {
    super(
      `Prepared hosted ${input.domain} domain root candidate is required.`,
    );
    this.name = "HostedCryptoDomainRootCandidateRequiredError";
    this.domain = input.domain;
  }
}

export class HostedDomainRootPreparationRequiredError extends Error {
  readonly reference: HostedDomainRootReference;

  constructor(input: { reference: HostedDomainRootReference }) {
    super("Prepared hosted domain root is required before the transaction begins.");
    this.name = "HostedDomainRootPreparationRequiredError";
    this.reference = input.reference;
  }
}

export function isHostedDomainRootEnvelopeUnavailableError(
  error: unknown,
): error is HostedDomainRootEnvelopeUnavailableError {
  return error instanceof HostedDomainRootEnvelopeUnavailableError;
}

export function isHostedDomainRootPreparationRequiredError(
  error: unknown,
): error is HostedDomainRootPreparationRequiredError {
  return error instanceof HostedDomainRootPreparationRequiredError;
}

interface HostedUserCryptoEnvelopeRow {
  id: string;
  userId: string;
  domain: HostedCryptoDomain;
  rootKeyId: string;
  status: string;
  signedEnvelopeJson: unknown;
  updatedAt: Date | string;
}

interface VerifiedHostedDomainRootEnvelopeRecord {
  envelope: HostedDomainRootKeyEnvelopeV1;
  rootKeyId: string;
  status: string;
  updatedAt: string;
}

export interface UnwrappedHostedDomainRoot {
  envelope: HostedDomainRootKeyEnvelopeV1;
  rootKey: Uint8Array;
}

export interface HostedDomainRootReference {
  domain: HostedCryptoDomain;
  rootKeyId: string;
  userId: string;
}

export interface UnwrappedHostedDomainRootReference
  extends HostedDomainRootReference, UnwrappedHostedDomainRoot {}

export type PreparedHostedCryptoDomainRootCandidates =
  ReadonlyMap<HostedCryptoDomain, HostedDomainRootKeyEnvelopeV1>;

// Metadata only: preparation snapshots never replace locked root authority.
const preparedActiveHostedDomainRootRows = new WeakMap<
  PreparedHostedCryptoDomainRootCandidates,
  ReadonlyMap<HostedCryptoDomain, HostedUserCryptoEnvelopeRow>
>();

export interface PreparedHostedDomainRootForWeb {
  readonly domain: HostedCryptoDomain;
  readonly rootKeyId: string;
  readonly userId: string;
}

interface PreparedHostedDomainRootForWebDetails {
  preparedCandidates: PreparedHostedCryptoDomainRootCandidates;
  reason: string;
  root: Promise<CachedUnwrappedHostedDomainRoot>;
}

const preparedHostedDomainRootsForWeb = new WeakMap<
  PreparedHostedDomainRootForWeb,
  PreparedHostedDomainRootForWebDetails
>();

export class HostedDomainRootPreparationMismatchError extends Error {
  readonly code = "HOSTED_DOMAIN_ROOT_PREPARATION_MISMATCH";

  constructor() {
    super("Hosted domain root preparation is stale.");
    this.name = "HostedDomainRootPreparationMismatchError";
  }
}

/**
 * Provider-capable preparation for one Web-readable domain root. A missing
 * root is signed and prewarmed as an ephemeral candidate; an existing root is
 * unwrapped directly. The returned token contains crypto identity only.
 */
export async function prepareHostedDomainRootForWeb(input: {
  domain: HostedCryptoDomain;
  prepareMissing?: boolean;
  /** Already-discovered candidates; exact active-root authority is still revalidated. */
  preparedCandidates?: PreparedHostedCryptoDomainRootCandidates;
  prisma?: HostedCryptoClient;
  reason: string;
  signal?: AbortSignal;
  userId: string;
}): Promise<PreparedHostedDomainRootForWeb> {
  if (!WEB_UNWRAP_DOMAINS.has(input.domain)) {
    throw new Error(
      `Web is not allowed to prepare hosted ${input.domain} domain roots.`,
    );
  }
  const cache = getHostedDomainRootUnwrapCache();
  if (!cache) {
    throw new Error(
      "Hosted domain-root preparation requires a request-scoped unwrap cache.",
    );
  }
  const preparedCandidates = input.prepareMissing === false
    ? new Map<HostedCryptoDomain, HostedDomainRootKeyEnvelopeV1>()
    : input.preparedCandidates ?? await prepareHostedCryptoDomainRootCandidates({
        domains: [input.domain],
        prisma: input.prisma,
        userId: input.userId,
      });
  const candidate = preparedCandidates.get(input.domain);
  let rootKeyId: string;
  if (candidate) {
    await prewarmPreparedHostedCryptoDomainRootForWeb({
      domain: input.domain,
      prepared: preparedCandidates,
      signal: input.signal,
      userId: input.userId,
    });
    rootKeyId = candidate.rootKeyId;
  } else {
    const unwrapped = await unwrapActiveHostedDomainRootForWeb({
      domain: input.domain,
      prisma: input.prisma,
      retainFailureInScopedCache: true,
      signal: input.signal,
      userId: input.userId,
    }, preparedActiveHostedDomainRootRows.get(preparedCandidates)?.get(input.domain));
    try {
      rootKeyId = unwrapped.envelope.rootKeyId;
    } finally {
      unwrapped.rootKey.fill(0);
    }
  }

  const root = cache.get(
    createHostedDomainRootReferenceKey({
      domain: input.domain,
      rootKeyId,
      userId: input.userId,
    }),
  );
  if (!root) {
    throw new Error(
      "Hosted domain-root preparation was not retained in the scoped cache.",
    );
  }
  const cached = await root;
  if (
    cached.envelope.domain !== input.domain
    || cached.envelope.rootKeyId !== rootKeyId
    || cached.envelope.userId !== input.userId
  ) {
    throw new Error(
      "Hosted domain-root prepared cache entry does not match its identity.",
    );
  }

  const prepared = Object.freeze({
    domain: input.domain,
    rootKeyId,
    userId: input.userId,
  });
  preparedHostedDomainRootsForWeb.set(prepared, {
    preparedCandidates,
    reason: input.reason,
    root,
  });
  return prepared;
}

export function readPreparedHostedDomainRootForWebLocal(
  prepared: PreparedHostedDomainRootForWeb,
): {
  root: Promise<CachedUnwrappedHostedDomainRoot>;
  rootKeyId: string;
} {
  const details = preparedHostedDomainRootsForWeb.get(prepared);
  const root = getHostedDomainRootUnwrapCache()?.get(
    createHostedDomainRootReferenceKey(prepared),
  );
  if (!details || !root || root !== details.root) {
    throw new TypeError(
      "Hosted domain root is not the exact prepared scoped cache entry.",
    );
  }
  return {
    root,
    rootKeyId: prepared.rootKeyId,
  };
}

/**
 * Database-only commit/revalidation for a prepared root. It inserts the
 * prepared candidate or reads the existing winner under the canonical root
 * lock, then requires exact root identity.
 */
export async function revalidatePreparedHostedDomainRootForWebTx(input: {
  prepared: PreparedHostedDomainRootForWeb;
  tx: HostedCryptoTx;
}): Promise<{
  root: Promise<CachedUnwrappedHostedDomainRoot>;
  rootKeyId: string;
}> {
  const local = readPreparedHostedDomainRootForWebLocal(input.prepared);
  const details = preparedHostedDomainRootsForWeb.get(input.prepared);
  if (!details) {
    throw new TypeError("Hosted domain root preparation is missing.");
  }
  const active = await provisionActiveHostedDomainRootEnvelopeForUserOnlyTx({
    candidate: details.preparedCandidates.get(input.prepared.domain),
    domain: input.prepared.domain,
    reason: details.reason,
    tx: input.tx,
    userId: input.prepared.userId,
  });
  if (active.rootKeyId !== input.prepared.rootKeyId) {
    throw new HostedDomainRootPreparationMismatchError();
  }
  return local;
}

/**
 * Seeds the request-scoped unwrap cache from a prepared envelope that has not
 * been inserted yet. This lets a caller seal values and warm a later
 * transaction's local encryption path without retaining another plaintext-key
 * owner. The cache keeps its own copy and wipes it when the request scope
 * closes; this helper wipes the caller copy immediately.
 */
export async function prewarmPreparedHostedCryptoDomainRootForWeb(input: {
  domain: HostedCryptoDomain;
  prepared: PreparedHostedCryptoDomainRootCandidates;
  signal?: AbortSignal;
  userId: string;
}): Promise<void> {
  const envelope = input.prepared.get(input.domain);
  if (!envelope) {
    throw new HostedCryptoDomainRootCandidateRequiredError({
      domain: input.domain,
    });
  }
  if (envelope.domain !== input.domain || envelope.userId !== input.userId) {
    throw new TypeError("Prepared hosted domain root does not match its prewarm target.");
  }

  const cache = getHostedDomainRootUnwrapCache();
  if (!cache) {
    throw new Error(
      "Prepared hosted domain-root prewarm requires a request-scoped unwrap cache.",
    );
  }
  const activeCacheKey = `${input.userId}|${input.domain}|@active`;
  const unwrapped = await unwrapWithScopedCache(
    activeCacheKey,
    async () => ({
      envelope,
      rootKey: await unwrapEnvelopeForWeb({
        envelope,
        signal: input.signal,
      }),
    }),
    true,
  );
  try {
    if (unwrapped.envelope.rootKeyId !== envelope.rootKeyId) {
      throw new Error("Prepared hosted domain root conflicts with the scoped active root.");
    }
    const active = cache.get(activeCacheKey);
    const concreteCacheKey = `${input.userId}|${input.domain}|${envelope.rootKeyId}`;
    if (active && !cache.has(concreteCacheKey)) {
      cache.set(concreteCacheKey, active);
    }
  } finally {
    unwrapped.rootKey.fill(0);
  }
}

async function unwrapWithScopedCache(
  cacheKey: string,
  compute: () => Promise<UnwrappedHostedDomainRoot>,
  retainFailureInScopedCache = false,
): Promise<UnwrappedHostedDomainRoot> {
  const cache = getHostedDomainRootUnwrapCache();
  // A process-cache hit is not transaction preparation. Even without a scope,
  // cache-only consumers must fail before metadata or provider work.
  if (areHostedDomainRootProviderCallsDisabled() && !cache?.has(cacheKey)) {
    throw new HostedDomainRootPreparationMismatchError();
  }
  if (!cache) {
    return compute();
  }

  let pending = cache.get(cacheKey);
  if (!pending) {
    pending = compute();
    cache.set(cacheKey, pending);
    if (!retainFailureInScopedCache) {
      pending.catch(() => {
        cache.delete(cacheKey);
      });
    }
  }
  const unwrapped = await pending;
  return {
    envelope: unwrapped.envelope,
    // Uint8Array.from copies; Buffer#slice would alias the cached master,
    // which callers zeroize after use.
    rootKey: Uint8Array.from(unwrapped.rootKey),
  };
}

/**
 * Phase one of domain-root provisioning. Signing one envelope costs up to three
 * GCP KMS round trips, so the candidates are built here, before any transaction
 * or advisory lock is taken. Candidates are ephemeral: one that loses the
 * insert race is discarded, and a root key that was never persisted decrypts
 * nothing and is referenced by nothing. A caller retrying after its transaction
 * rolled back may reuse its prior candidates so the scoped unwrap cache stays
 * bound to the same ephemeral roots.
 */
export async function prepareHostedCryptoDomainRootCandidates(input: {
  domains?: readonly HostedCryptoDomain[];
  maxConcurrency?: number;
  prisma?: HostedCryptoClient;
  reusableCandidates?: PreparedHostedCryptoDomainRootCandidates;
  userId: string;
}): Promise<PreparedHostedCryptoDomainRootCandidates> {
  const prisma = input.prisma ?? getPrisma();
  const domains = [...new Set(input.domains ?? ALL_DOMAINS)];
  const activeRows = await readActiveHostedDomainRootRows({
    domains,
    prisma,
    userId: input.userId,
  });
  const prepared = new Map<HostedCryptoDomain, HostedDomainRootKeyEnvelopeV1>();
  preparedActiveHostedDomainRootRows.set(prepared, activeRows);
  const missing = domains.filter((domain) => !activeRows.has(domain));
  if (missing.length === 0) {
    return prepared;
  }
  const preparedEntries: Array<readonly [
    HostedCryptoDomain,
    HostedDomainRootKeyEnvelopeV1,
  ]> = [];
  const pending = missing.flatMap((domain, index) => {
    const reusable = input.reusableCandidates?.get(domain);
    if (!reusable) {
      return [{ domain, index }];
    }
    if (reusable.domain !== domain || reusable.userId !== input.userId) {
      throw new TypeError(
        "Reusable hosted domain root candidate does not match the requested user/domain.",
      );
    }
    preparedEntries[index] = [domain, reusable];
    return [];
  });
  if (pending.length === 0) {
    for (const [domain, envelope] of preparedEntries) {
      prepared.set(domain, envelope);
    }
    return prepared;
  }
  const maxConcurrency = input.maxConcurrency ?? missing.length;
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency <= 0) {
    throw new ContractValidationError("Hosted domain-root preparation concurrency must be a positive integer.");
  }
  let firstError: unknown;
  let hasError = false;
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(maxConcurrency, pending.length) },
    async () => {
      while (!hasError) {
        const pendingEntry = pending[nextIndex];
        nextIndex += 1;
        if (!pendingEntry) {
          return;
        }
        const { domain, index } = pendingEntry;
        try {
          preparedEntries[index] = [
            domain,
            await createSignedHostedDomainRootEnvelope({
              domain,
              userId: input.userId,
            }),
          ];
        } catch (error) {
          if (!hasError) {
            firstError = error;
            hasError = true;
          }
          return;
        }
      }
    },
  );
  await Promise.all(workers);
  if (hasError) {
    throw firstError;
  }
  for (const [domain, envelope] of preparedEntries) {
    prepared.set(domain, envelope);
  }
  return prepared;
}

export async function provisionHostedCryptoDomainRootsForUser(input: {
  prisma?: PrismaClient;
  reason?: string;
  userId: string;
}): Promise<void> {
  const prisma = input.prisma ?? getPrisma();
  const prepared = await prepareHostedCryptoDomainRootCandidates({
    prisma,
    userId: input.userId,
  });
  await prisma.$transaction(async (tx) => {
    await provisionPreparedHostedCryptoDomainRootsTx({
      prepared,
      reason: input.reason,
      tx,
      userId: input.userId,
    });
  });
}

/**
 * Transaction-only commit phase. This API has no signing fallback: callers
 * must prepare candidates before opening their transaction. An empty map is
 * valid when every root already exists.
 */
export async function provisionPreparedHostedCryptoDomainRootsTx(input: {
  prepared: PreparedHostedCryptoDomainRootCandidates;
  reason?: string;
  tx: HostedCryptoTx;
  userId: string;
}): Promise<void> {
  for (const domain of ALL_DOMAINS) {
    await provisionActiveHostedDomainRootEnvelopeForUserOnlyTx({
      candidate: input.prepared.get(domain),
      domain,
      reason: input.reason ?? "hosted-crypto.provision",
      tx: input.tx,
      userId: input.userId,
    });
  }
}

/**
 * Legacy all-domain bridge for inbound Family member activation, whose member
 * id may still be created after `BEGIN`. Candidate signing happens before the
 * first per-domain lock, but
 * the caller retains its outer connection and every `pg_advisory_xact_lock`
 * remains held until that outer transaction ends. New transaction code must
 * use the prepared-only commit API above.
 *
 * Signup identity creation uses the separate single-domain legacy
 * surface below. Active Family Stripe reconciliation prepares every bounded
 * member candidate before opening its owner transaction.
 */
export async function provisionHostedCryptoDomainRootsForUserTx(input: {
  reason?: string;
  tx: HostedCryptoTx;
  userId: string;
}): Promise<void> {
  const prepared = await prepareHostedCryptoDomainRootCandidates({
    prisma: input.tx,
    userId: input.userId,
  });
  await provisionPreparedHostedCryptoDomainRootsTx({
    prepared,
    reason: input.reason,
    tx: input.tx,
    userId: input.userId,
  });
}

export async function readUserIdsWithActiveHostedCryptoDomainRootsTx(input: {
  tx: HostedCryptoClient;
  userIds: readonly string[];
}): Promise<ReadonlySet<string>> {
  const userIds = [...new Set(input.userIds)];
  if (userIds.length === 0) {
    return new Set();
  }

  const rows = await input.tx.$queryRaw<Array<{ userId: string }>>(Prisma.sql`
    SELECT user_id AS "userId"
    FROM hosted_user_crypto_envelope
    WHERE user_id IN (${Prisma.join(userIds)})
      AND status = 'active'::hosted_crypto_envelope_status
      AND domain IN (
        'control'::hosted_crypto_domain,
        'device'::hosted_crypto_domain,
        'ingress'::hosted_crypto_domain,
        'runtime'::hosted_crypto_domain
      )
    GROUP BY user_id
    HAVING COUNT(DISTINCT domain) = ${ALL_DOMAINS.length}
  `);

  return new Set(rows.map((row) => row.userId));
}

export async function hasActiveHostedCryptoDomainRootsForUserTx(input: {
  tx: HostedCryptoClient;
  userId: string;
}): Promise<boolean> {
  const userIds = await readUserIdsWithActiveHostedCryptoDomainRootsTx({
    tx: input.tx,
    userIds: [input.userId],
  });
  return userIds.has(input.userId);
}

/**
 * Provider-capable single-domain legacy surface for identity owners that can
 * create the durable member id only inside their transaction. Callers that
 * know the member id before `BEGIN` must prepare and use the commit-only API.
 */
export async function provisionActiveHostedDomainRootEnvelopeForUserOnly(input: {
  domain: HostedCryptoDomain;
  prisma?: HostedCryptoClient;
  reason?: string;
  userId: string;
}): Promise<HostedDomainRootKeyEnvelopeV1> {
  const prisma = input.prisma ?? getPrisma();
  const reason = input.reason ?? "hosted-crypto.provision-domain-root";
  const prepared = await prepareHostedCryptoDomainRootCandidates({
    domains: [input.domain],
    prisma,
    userId: input.userId,
  });
  if (hasPrismaTransactionRoot(prisma)) {
    return prisma.$transaction((tx) =>
      provisionActiveHostedDomainRootEnvelopeForUserOnlyTx({
        candidate: prepared.get(input.domain),
        domain: input.domain,
        reason,
        tx,
        userId: input.userId,
      }),
    );
  }
  return provisionActiveHostedDomainRootEnvelopeForUserOnlyTx({
    candidate: prepared.get(input.domain),
    domain: input.domain,
    reason,
    tx: prisma,
    userId: input.userId,
  });
}

export async function unwrapHostedDomainRootForWeb(input: {
  domain: HostedCryptoDomain;
  prisma?: HostedCryptoClient;
  /**
   * Retains a rejected unwrap only until the current scoped cache closes.
   * Preflight callers use this when retrying inside the immediately following
   * transaction would repeat the same provider request while holding a
   * connection. Ordinary callers continue to evict failures for later retry.
   */
  retainFailureInScopedCache?: boolean;
  signal?: AbortSignal;
  userId: string;
}): Promise<UnwrappedHostedDomainRoot> {
  return unwrapActiveHostedDomainRootForWeb(input);
}

async function unwrapActiveHostedDomainRootForWeb(
  input: Parameters<typeof unwrapHostedDomainRootForWeb>[0],
  preparedRow?: HostedUserCryptoEnvelopeRow,
): Promise<UnwrappedHostedDomainRoot> {
  if (!WEB_UNWRAP_DOMAINS.has(input.domain)) {
    throw new Error(`Web is not allowed to unwrap hosted ${input.domain} domain roots.`);
  }
  const activeCacheKey = `${input.userId}|${input.domain}|@active`;
  const unwrapped = await unwrapWithScopedCache(
    activeCacheKey,
    async () => {
      const envelope = preparedRow
        ? await parseAssertAndVerifyEnvelope(preparedRow, input)
        : await readActiveHostedDomainRootEnvelopeOrThrow({
            domain: input.domain,
            prisma: input.prisma,
            userId: input.userId,
          });
      const concreteCacheKey = createHostedDomainRootReferenceKey({
        domain: input.domain,
        rootKeyId: envelope.rootKeyId,
        userId: input.userId,
      });
      const concrete = getHostedDomainRootUnwrapCache()?.get(concreteCacheKey);
      const rootKey = concrete
        ? Uint8Array.from((await concrete).rootKey)
        : await unwrapEnvelopeForWeb({ envelope, signal: input.signal });
      return { envelope, rootKey };
    },
    input.retainFailureInScopedCache,
  );
  const cache = getHostedDomainRootUnwrapCache();
  const active = cache?.get(activeCacheKey);
  const concreteCacheKey = `${input.userId}|${input.domain}|${unwrapped.envelope.rootKeyId}`;
  if (active && !cache?.has(concreteCacheKey)) {
    cache?.set(concreteCacheKey, active);
  }
  return unwrapped;
}

export async function unwrapHostedDomainRootForWebByRootKeyId(input: {
  domain: HostedCryptoDomain;
  prisma?: HostedCryptoClient;
  rootKeyId: string;
  signal?: AbortSignal;
  userId: string;
}): Promise<UnwrappedHostedDomainRoot> {
  if (!WEB_UNWRAP_DOMAINS.has(input.domain)) {
    throw new Error(`Web is not allowed to unwrap hosted ${input.domain} domain roots.`);
  }
  return unwrapWithScopedCache(
    `${input.userId}|${input.domain}|${input.rootKeyId}`,
    async () => {
      const envelope = await readHostedDomainRootEnvelopeByRootKeyIdOrThrow(input);
      const rootKey = await unwrapEnvelopeForWeb({ envelope, signal: input.signal });
      return { envelope, rootKey };
    },
  );
}

export async function unwrapHostedDomainRootsForWebByRootKeyIds(input: {
  prisma?: HostedCryptoClient;
  references: readonly HostedDomainRootReference[];
  /** Retains provider failures only for the lifetime of the active request scope. */
  retainFailureInScopedCache?: boolean;
  signal?: AbortSignal;
}): Promise<UnwrappedHostedDomainRootReference[]> {
  const referencesByKey = new Map<string, HostedDomainRootReference>();
  for (const reference of input.references) {
    if (!WEB_UNWRAP_DOMAINS.has(reference.domain)) {
      throw new Error(`Web is not allowed to unwrap hosted ${reference.domain} domain roots.`);
    }
    referencesByKey.set(createHostedDomainRootReferenceKey(reference), reference);
  }
  const references = [...referencesByKey.values()];
  if (references.length === 0) {
    return [];
  }

  const scopedCache = getHostedDomainRootUnwrapCache();
  const cachedBeforeMetadata = references.flatMap((reference) => {
    const cached = scopedCache?.get(createHostedDomainRootReferenceKey(reference));
    return cached ? [cached] : [];
  });
  if (cachedBeforeMetadata.length > 0) {
    const settledCached = await Promise.allSettled(cachedBeforeMetadata);
    const failedCached = settledCached.find((result) => result.status === "rejected");
    if (failedCached) {
      throw failedCached.reason;
    }
  }
  const cachedByKey = new Map(
    references.flatMap((reference) => {
      const key = createHostedDomainRootReferenceKey(reference);
      const cached = scopedCache?.get(key);
      return cached ? [[key, cached] as const] : [];
    }),
  );
  const uncachedReferences = references.filter((reference) =>
    !cachedByKey.has(createHostedDomainRootReferenceKey(reference))
  );
  const prisma = input.prisma ?? getPrisma();
  let rows: HostedUserCryptoEnvelopeRow[];
  try {
    rows = uncachedReferences.length > 0
      ? await readDecryptableHostedDomainRootEnvelopeRows({
          prisma,
          references: uncachedReferences,
        })
      : [];
  } catch (error) {
    retainHostedDomainRootReferenceFailure({
      cache: scopedCache,
      error,
      references: uncachedReferences,
      retain: input.retainFailureInScopedCache === true,
    });
    throw error;
  }
  const rowsByKey = new Map(
    rows.map((row) => [createHostedDomainRootReferenceKey(row), row] as const),
  );
  const verifiedByKey = new Map<string, HostedDomainRootKeyEnvelopeV1>();
  for (const reference of uncachedReferences) {
    try {
      const row = rowsByKey.get(createHostedDomainRootReferenceKey(reference));
      if (!row) {
        throw new HostedDomainRootEnvelopeUnavailableError({
          domain: reference.domain,
        });
      }
      verifiedByKey.set(
        createHostedDomainRootReferenceKey(reference),
        await parseAssertAndVerifyEnvelope(row, reference),
      );
    } catch (error) {
      retainHostedDomainRootReferenceFailure({
        cache: scopedCache,
        error,
        references: [reference],
        retain: input.retainFailureInScopedCache === true,
      });
      throw error;
    }
  }

  const unwrapped: UnwrappedHostedDomainRootReference[] = [];
  try {
    for (let offset = 0; offset < references.length; offset += WEB_BATCH_UNWRAP_CONCURRENCY) {
      const chunk = references.slice(offset, offset + WEB_BATCH_UNWRAP_CONCURRENCY);
      const results = await Promise.allSettled(
        chunk.map(async (reference) => {
          const cacheKey = createHostedDomainRootReferenceKey(reference);
          const cachedPromise = cachedByKey.get(cacheKey);
          if (cachedPromise) {
            const unwrappedRoot = await cachedPromise;
            return {
              ...reference,
              envelope: unwrappedRoot.envelope,
              rootKey: Uint8Array.from(unwrappedRoot.rootKey),
            };
          }
          const envelope = verifiedByKey.get(cacheKey);
          if (!envelope) {
            throw new HostedDomainRootEnvelopeUnavailableError({
              domain: reference.domain,
            });
          }
          const cached = await unwrapWithScopedCache(
            cacheKey,
            async () => ({
              envelope,
              rootKey: await unwrapEnvelopeForWeb({
                envelope,
                signal: input.signal,
              }),
            }),
            input.retainFailureInScopedCache,
          );
          return {
            ...reference,
            envelope,
            rootKey: cached.rootKey,
          };
        }),
      );
      let hasError = false;
      let firstError: unknown;
      for (const result of results) {
        if (result.status === "fulfilled") {
          unwrapped.push(result.value);
        } else if (!hasError) {
          hasError = true;
          firstError = result.reason;
        }
      }
      if (hasError) {
        throw firstError;
      }
    }
    return unwrapped;
  } catch (error) {
    for (const root of unwrapped) {
      root.rootKey.fill(0);
    }
    throw error;
  }
}

/**
 * Copies only roots that were prepared in the active request scope. This is
 * the transaction-safe counterpart to the metadata/KMS batch above: it does
 * no database or provider work, drains every cached promise it observes, and
 * returns caller-owned copies that must be wiped after use.
 */
export async function readPreparedHostedDomainRootsForWebByRootKeyIds(input: {
  references: readonly HostedDomainRootReference[];
}): Promise<UnwrappedHostedDomainRootReference[]> {
  const referencesByKey = new Map<string, HostedDomainRootReference>();
  for (const reference of input.references) {
    if (!WEB_UNWRAP_DOMAINS.has(reference.domain)) {
      throw new Error(`Web is not allowed to unwrap hosted ${reference.domain} domain roots.`);
    }
    referencesByKey.set(createHostedDomainRootReferenceKey(reference), reference);
  }
  const references = [...referencesByKey.values()];
  if (references.length === 0) {
    return [];
  }

  const cache = getHostedDomainRootUnwrapCache();
  const settled = await Promise.allSettled(references.map(async (reference) => {
    const pending = cache?.get(createHostedDomainRootReferenceKey(reference));
    if (!pending) {
      throw new HostedDomainRootPreparationRequiredError({ reference });
    }
    const unwrapped = await pending;
    if (
      unwrapped.envelope.domain !== reference.domain
      || unwrapped.envelope.rootKeyId !== reference.rootKeyId
      || unwrapped.envelope.userId !== reference.userId
    ) {
      throw new Error("Prepared hosted domain root does not match its requested reference.");
    }
    return {
      ...reference,
      envelope: unwrapped.envelope,
      rootKey: Uint8Array.from(unwrapped.rootKey),
    };
  }));

  const roots: UnwrappedHostedDomainRootReference[] = [];
  let firstError: unknown;
  let hasError = false;
  for (const result of settled) {
    if (result.status === "fulfilled") {
      roots.push(result.value);
    } else if (!hasError) {
      firstError = result.reason;
      hasError = true;
    }
  }
  if (hasError) {
    for (const root of roots) {
      root.rootKey.fill(0);
    }
    throw firstError;
  }
  return roots;
}

function retainHostedDomainRootReferenceFailure(input: {
  cache: ReturnType<typeof getHostedDomainRootUnwrapCache>;
  error: unknown;
  references: readonly HostedDomainRootReference[];
  retain: boolean;
}): void {
  if (!input.cache || !input.retain || input.references.length === 0) {
    return;
  }
  const rejected = Promise.reject<UnwrappedHostedDomainRoot>(input.error);
  void rejected.catch(() => undefined);
  for (const reference of input.references) {
    const cacheKey = createHostedDomainRootReferenceKey(reference);
    if (!input.cache.has(cacheKey)) {
      input.cache.set(cacheKey, rejected);
    }
  }
}

export async function readHostedRuntimeCryptoContextForWorker(input: {
  prisma?: HostedCryptoClient;
  userId: string;
}): Promise<{
  cacheMaxAgeMs: number;
  cryptoContextVersion: string;
  envelopes: {
    ingress: HostedDomainRootKeyEnvelopeV1;
    runtime: HostedDomainRootKeyEnvelopeV1;
  };
  schema: "murph.hosted-runtime-crypto-context.v1";
  userId: string;
}> {
  const prisma = input.prisma ?? getPrisma();
  const rows = await readActiveHostedDomainRootRows({
    domains: ["ingress", "runtime"],
    prisma,
    userId: input.userId,
  });
  const ingress = await verifyHostedDomainRootEnvelopeRecord(rows.get("ingress") ?? null, {
    domain: "ingress",
    userId: input.userId,
  });
  const runtime = await verifyHostedDomainRootEnvelopeRecord(rows.get("runtime") ?? null, {
    domain: "runtime",
    userId: input.userId,
  });
  return {
    cacheMaxAgeMs: HOSTED_RUNTIME_CRYPTO_CONTEXT_CACHE_MAX_AGE_MS,
    cryptoContextVersion: createHostedRuntimeCryptoContextVersion({
      ingress,
      runtime,
      userId: input.userId,
    }),
    envelopes: { ingress: ingress.envelope, runtime: runtime.envelope },
    schema: "murph.hosted-runtime-crypto-context.v1",
    userId: input.userId,
  };
}

export async function readHostedRuntimeIngressCryptoContextForWorker(input: {
  prisma?: HostedCryptoClient;
  userId: string;
}) {
  const prisma = input.prisma ?? getPrisma();
  const rows = await prisma.$queryRaw<HostedUserCryptoEnvelopeRow[]>`
    SELECT
      id,
      user_id AS "userId",
      domain::text AS domain,
      root_key_id AS "rootKeyId",
      status::text AS status,
      signed_envelope_json AS "signedEnvelopeJson",
      updated_at AS "updatedAt"
    FROM hosted_user_crypto_envelope
    WHERE user_id = ${input.userId}
      AND domain = 'ingress'::hosted_crypto_domain
      AND status = 'active'::hosted_crypto_envelope_status
      AND EXISTS (SELECT 1 FROM hosted_workspace WHERE user_id = ${input.userId})
    ORDER BY created_at DESC
    LIMIT 1
  `;
  const ingress = await verifyHostedDomainRootEnvelopeRecord(rows[0] ?? null, {
    domain: "ingress",
    userId: input.userId,
  });
  return {
    cacheMaxAgeMs: HOSTED_RUNTIME_CRYPTO_CONTEXT_CACHE_MAX_AGE_MS,
    cryptoContextVersion: createHostedRuntimeCryptoContextVersion({ ingress, userId: input.userId }),
    envelopes: { ingress: ingress.envelope },
    schema: "murph.hosted-runtime-crypto-context.v1" as const,
    userId: input.userId,
  };
}

async function provisionActiveHostedDomainRootEnvelopeForUserOnlyTx(input: {
  candidate?: HostedDomainRootKeyEnvelopeV1 | undefined;
  domain: HostedCryptoDomain;
  reason: string;
  tx: HostedCryptoTx;
  userId: string;
}): Promise<HostedDomainRootKeyEnvelopeV1> {
  if (
    input.candidate
    && (input.candidate.domain !== input.domain || input.candidate.userId !== input.userId)
  ) {
    throw new Error("Prepared hosted domain root candidate does not match the requested user/domain.");
  }

  // The advisory lock orders contenders before the re-read, while the partial
  // unique active-envelope index is the database backstop. Because this is a
  // transaction-scoped lock, it remains held until the caller's outer
  // transaction ends. A prepared candidate is inserted here or discarded
  // here; it is never a reason to skip either boundary.
  await acquireHostedDomainRootAuthorityLockTx({
    domain: input.domain,
    tx: input.tx,
    userId: input.userId,
  });

  const existing = await readActiveHostedDomainRootEnvelopeRow({
    domain: input.domain,
    tx: input.tx,
    userId: input.userId,
  });
  if (existing) {
    return parseAssertAndVerifyEnvelope(existing, input);
  }

  if (!input.candidate) {
    throw new HostedCryptoDomainRootCandidateRequiredError({
      domain: input.domain,
    });
  }
  return insertActiveDomainRootTx(input.tx, input.candidate, input.reason, null);
}

async function insertActiveDomainRootTx(
  tx: HostedCryptoTx,
  created: HostedDomainRootKeyEnvelopeV1,
  reason: string,
  rotatedFrom: string | null,
): Promise<HostedDomainRootKeyEnvelopeV1> {
  const id = crypto.randomUUID();
  await tx.$executeRaw`
    INSERT INTO hosted_user_crypto_envelope (
      id,
      user_id,
      domain,
      root_key_id,
      status,
      signed_envelope_json,
      activated_at,
      updated_at,
      rotated_from_root_key_id
    ) VALUES (
      ${id},
      ${created.userId},
      ${created.domain}::hosted_crypto_domain,
      ${created.rootKeyId},
      'active'::hosted_crypto_envelope_status,
      ${JSON.stringify(created)}::jsonb,
      NOW(),
      NOW(),
      ${rotatedFrom}
    )
  `;
  await recordHostedCryptoAuditTx({
    action: rotatedFrom ? "domain-root.rotated" : "domain-root.provisioned",
    actor: "web",
    domain: created.domain,
    reason,
    recipientKinds: created.wraps.map((wrap) => wrap.recipient),
    rootKeyId: created.rootKeyId,
    tx,
    userId: created.userId,
  });
  return created;
}

async function createSignedHostedDomainRootEnvelope(input: {
  config?: HostedWebCryptoConfig;
  generation?: number;
  domain: HostedCryptoDomain;
  userId: string;
}): Promise<HostedDomainRootKeyEnvelopeV1> {
  const config = input.config ?? getHostedWebCryptoConfig();
  const rootKey = generateHostedDomainRootKey();

  try {
    const rootKeyId = createHostedDomainRootKeyId(input.domain);
    const nowIso = new Date().toISOString();
    const wraps: HostedDomainRootKeyWrap[] = [];

    const kmsRecipient = kmsRecipientForDomain(input.domain);
    if (kmsRecipient) {
      const encryptionContext = buildHostedDomainRootWrapContext({
        domain: input.domain,
        env: config.env,
        recipient: kmsRecipient,
        rootKeyId,
        userId: input.userId,
      });
      const additionalAuthenticatedData = serializeAdditionalAuthenticatedData(encryptionContext);
      const encrypted = await config.gcpKms.encrypt({
        additionalAuthenticatedData,
        keyName: config.webWrapKmsKeyName,
        plaintext: rootKey,
      });
      wraps.push({
        additionalAuthenticatedData,
        ciphertextBlob: encrypted.ciphertext,
        encryptionContext,
        kind: "gcp-kms",
        kmsKeyName: config.webWrapKmsKeyName,
        recipient: kmsRecipient,
      });
    }

    for (const recipient of activeDomainRecipients(input.domain, config)) {
      wraps.push(await createRecipientWrap({
        ...recipient, domain: input.domain, env: config.env, rootKey, rootKeyId, userId: input.userId,
      }));
    }

    const body: HostedDomainRootKeyEnvelopeBodyV1 = {
      createdAt: nowIso,
      domain: input.domain,
      generation: input.generation ?? 1,
      rootKeyId,
      schema: "murph.hosted-domain-root-key-envelope.v1",
      updatedAt: nowIso,
      userId: input.userId,
      wraps,
    };
    return await signDomainRootEnvelope(body, config, activeAuthorityAlgorithm(config), nowIso);
  } finally {
    rootKey.fill(0);
  }
}

export function activeAuthorityAlgorithm(config: Pick<HostedWebCryptoConfig, "authoritySignPublicKeyPem">) {
  return detectHostedAuthorityVerifyPublicKeyAlgorithm(config.authoritySignPublicKeyPem) === "ML-DSA-65"
    ? "GCP-KMS-ML-DSA-65"
    : "GCP-KMS-EC-P256-SHA256";
}

async function signDomainRootEnvelope(
  body: HostedDomainRootKeyEnvelopeBodyV1,
  config: HostedWebCryptoConfig,
  alg: HostedDomainRootKeyAuthoritySignatureV1["alg"],
  signedAt?: string,
): Promise<HostedDomainRootKeyEnvelopeV1> {
  const message = buildHostedDomainRootEnvelopeSigningPayload(body);
  try {
    const signature = await config.gcpKms.asymmetricSign({
      keyVersionName: config.authoritySignKeyVersionName,
      message,
      mode: alg === "GCP-KMS-ML-DSA-65" ? "raw-data" : "digest-sha256",
    });
    if (signature.keyVersionName !== config.authoritySignKeyVersionName) {
      throw new Error("Hosted domain root signer returned an unexpected key version.");
    }
    const envelope = attachHostedDomainRootEnvelopeSignature({ alg, body, signedAt, ...signature });
    await assertValidAuthoritySignature(envelope, config.authoritySignPublicKeyPem);
    return envelope;
  } finally {
    message.fill(0);
  }
}

/** Resume after nextCursor. A subsequent sweep picks up skipped concurrent writes. */
export async function resignHostedDomainRootEnvelopesBatch(input: {
  afterId?: string | null;
  limit?: number;
  prisma?: HostedCryptoBatchClient;
} = {}): Promise<{ resigned: number; conflicts: number; nextCursor: string | null }> {
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError("Hosted authority re-sign batch limit must be between 1 and 100.");
  }
  const prisma: HostedCryptoBatchClient = input.prisma ?? getPrisma();
  const config = getHostedWebCryptoConfig();
  const alg = activeAuthorityAlgorithm(config);
  const rows = await prisma.$queryRaw<Array<HostedUserCryptoEnvelopeRow & { signedEnvelopeJson: Prisma.JsonObject }>>`
    SELECT id, user_id AS "userId", domain, root_key_id AS "rootKeyId", status,
           signed_envelope_json AS "signedEnvelopeJson",
           to_char(updated_at, 'YYYY-MM-DD HH24:MI:SS.US') AS "updatedAt"
    FROM hosted_user_crypto_envelope
    WHERE status IN ('active', 'decrypt_only')
      ${input.afterId == null ? Prisma.empty : Prisma.sql`AND id > ${input.afterId}`}
    ORDER BY id ASC
    LIMIT ${limit}
  `;
  let resigned = 0;
  const pending = rows.filter(({ signedEnvelopeJson }) => {
    const signature = signedEnvelopeJson.authoritySignature;
    return !isRecord(signature)
      || signature.keyVersionName !== config.authoritySignKeyVersionName
      || signature.alg !== alg;
  });
  for (const row of pending) {
    const prior = await parseAssertAndVerifyEnvelope(row, row, config);
    const body = getHostedDomainRootEnvelopeBody(prior);
    if (!isDeepStrictEqual(row.signedEnvelopeJson, { ...body, authoritySignature: row.signedEnvelopeJson.authoritySignature })) {
      throw new Error("Stored domain root envelope body differs from its verified signing payload.");
    }
    const signed = await signDomainRootEnvelope(body, config, alg);
    resigned += await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM hosted_member WHERE id = ${row.userId} FOR KEY SHARE`;
      const count = await tx.$executeRaw`
        UPDATE hosted_user_crypto_envelope
        SET signed_envelope_json = jsonb_set(signed_envelope_json, '{authoritySignature}', ${JSON.stringify(signed.authoritySignature)}::jsonb),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ${row.id} AND updated_at = ${row.updatedAt}::timestamp
          AND status IN ('active', 'decrypt_only')
          AND signed_envelope_json = ${JSON.stringify(row.signedEnvelopeJson)}::jsonb
      `;
      if (count === 1) {
        await recordHostedCryptoAuditTx({
          action: "resign",
          actor: "web",
          domain: row.domain,
          reason: "authority key migration",
          recipientKinds: prior.wraps.map((wrap) => wrap.recipient),
          rootKeyId: row.rootKeyId,
          tx,
          userId: row.userId,
        });
      }
      return count;
    });
  }
  return {
    resigned,
    conflicts: pending.length - resigned,
    nextCursor: rows.at(-1)?.id ?? null,
  };
}

/** Scan active rows by id. Start a new sweep to retry CAS conflicts. */
export async function rotateHostedDomainRootsToActiveRecipientBatch(input: {
  afterId?: string | null;
  limit?: number;
  prisma?: HostedCryptoBatchClient;
} = {}): Promise<{ rotated: number; conflicts: number; nextCursor: string | null }> {
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError("Hosted recipient rotation batch limit must be between 1 and 100.");
  }
  const prisma: HostedCryptoBatchClient = input.prisma ?? getPrisma();
  const config = getHostedWebCryptoConfig();
  // Ingress and runtime share the same configured recipient set.
  const recipients = activeDomainRecipients("runtime", config);
  requireMlKemRecipients(recipients);
  const rows = await prisma.$queryRaw<HostedUserCryptoEnvelopeRow[]>`
    SELECT id, user_id AS "userId", domain, root_key_id AS "rootKeyId", status,
           signed_envelope_json AS "signedEnvelopeJson",
           to_char(updated_at, 'YYYY-MM-DD HH24:MI:SS.US') AS "updatedAt"
    FROM hosted_user_crypto_envelope
    WHERE status = 'active' AND domain IN ('ingress', 'runtime')
      ${input.afterId == null ? Prisma.empty : Prisma.sql`AND id > ${input.afterId}`}
    ORDER BY id ASC
    LIMIT ${limit}
  `;
  let rotated = 0;
  let conflicts = 0;
  for (const row of rows) {
    const prior = await parseAssertAndVerifyEnvelope(row, row, config);
    if (hasCurrentRecipientWraps(prior, config.env, recipients)) continue;
    const generation = prior.generation + 1;
    if (!Number.isSafeInteger(generation)) throw new Error("Invalid successor root generation.");
    const fresh = await createSignedHostedDomainRootEnvelope({ config, domain: row.domain, generation, userId: row.userId });
    const committed = await prisma.$transaction(async (tx) => {
      await lockDomainRootMigrationTx(tx, row);
      const count = await tx.$executeRaw`
        UPDATE hosted_user_crypto_envelope
        SET status = 'decrypt_only', decrypt_only_at = NOW(), updated_at = NOW()
        WHERE id = ${row.id} AND user_id = ${row.userId} AND domain = ${row.domain}::hosted_crypto_domain
          AND status = 'active' AND root_key_id = ${prior.rootKeyId} AND updated_at = ${row.updatedAt}::timestamp
          AND signed_envelope_json = ${JSON.stringify(row.signedEnvelopeJson)}::jsonb
      `;
      if (count !== 1) return false;
      await insertActiveDomainRootTx(tx, fresh, "active recipient rotation", prior.rootKeyId);
      return true;
    });
    if (committed) rotated++;
    else conflicts++;
  }
  return { conflicts, nextCursor: rows.at(-1)?.id ?? null, rotated };
}

async function lockDomainRootMigrationTx(tx: HostedCryptoTx, row: HostedUserCryptoEnvelopeRow) {
  // Ingress writers take the member lock before the domain lock. Both successor
  // inserts and in-place rewrap audits need the member FK lock.
  await tx.$queryRaw`SELECT id FROM hosted_member WHERE id = ${row.userId} FOR KEY SHARE`;
  await acquireHostedDomainRootAuthorityLockTx({ domain: row.domain, tx, userId: row.userId });
}

interface ActiveDomainRecipient {
  publicJwk: HostedRecipientPublicJwk;
  recipient: HostedCryptoEcdhRecipientKind;
  recipientKeyId: string;
  teePolicyId?: string;
}

function activeDomainRecipients(domain: HostedCryptoDomain, config: HostedWebCryptoConfig): ActiveDomainRecipient[] {
  const recipients: ActiveDomainRecipient[] = [];
  if (domain === "ingress" || domain === "runtime") {
    recipients.push({ recipient: "cloudflare-automation-secret", ...selectActiveHostedCloudflareAutomationRecipient(config) });
    if (config.teeRuntimePublicJwk && config.teeRuntimeRecipientKeyId && config.teeRuntimeAttestedPolicyId) {
      recipients.push({
        publicJwk: config.teeRuntimePublicJwk, recipient: "tee-runtime-attested",
        recipientKeyId: config.teeRuntimeRecipientKeyId, teePolicyId: config.teeRuntimeAttestedPolicyId,
      });
    }
  }
  if (config.recoveryPublicJwk && config.recoveryRecipientKeyId) {
    recipients.push({
      publicJwk: config.recoveryPublicJwk, recipient: "recovery-offline", recipientKeyId: config.recoveryRecipientKeyId,
    });
  }
  return recipients;
}

function requireMlKemRecipients(recipients: ActiveDomainRecipient[]) {
  if (recipients.some(({ publicJwk }) => publicJwk.kty !== "AKP")) {
    throw new Error("Hosted recipient migration requires active ML-KEM-768 recipients.");
  }
}

function hasCurrentRecipientWraps(envelope: HostedDomainRootKeyEnvelopeV1, env: string, recipients: ActiveDomainRecipient[]) {
  const { domain, rootKeyId, userId } = envelope;
  const expectedCount = recipients.length + Number(kmsRecipientForDomain(domain) !== null);
  return envelope.wraps.length === expectedCount && recipients.every(target => {
    const wrap = findHostedDomainRootWrap({ envelope, recipient: target.recipient });
    return wrap?.kind === "ml-kem-768-hkdf-sha256-aes-256-gcm"
      && wrap.recipientKeyId === target.recipientKeyId
      && wrap.teePolicyId === target.teePolicyId
      && isDeepStrictEqual(wrap.encryptionContext, buildHostedDomainRootWrapContext({ domain, env, rootKeyId, userId, recipient: target.recipient }));
  });
}

async function prepareKmsReadableRewrap(row: HostedUserCryptoEnvelopeRow, config: HostedWebCryptoConfig) {
  const prior = await parseAssertAndVerifyEnvelope(row, row, config);
  const kmsRecipient = kmsRecipientForDomain(row.domain);
  const kmsWrap = kmsRecipient && findHostedDomainRootWrap({ envelope: prior, recipient: kmsRecipient });
  if (!kmsRecipient || kmsWrap?.kind !== "gcp-kms") throw new Error("Missing Web KMS wrap.");
  assertExpectedGcpKmsWrap({ envelope: prior, recipient: kmsRecipient, wrap: kmsWrap }, config);

  const recipients = activeDomainRecipients(row.domain, config);
  requireMlKemRecipients(recipients);
  if (hasCurrentRecipientWraps(prior, config.env, recipients)) return null;

  const identity = { domain: row.domain, env: config.env, rootKeyId: prior.rootKeyId, userId: row.userId };
  const { plaintext: rootKey } = await config.gcpKms.decrypt({
    additionalAuthenticatedData: kmsWrap.additionalAuthenticatedData, ciphertext: kmsWrap.ciphertextBlob, keyName: kmsWrap.kmsKeyName,
  });
  try {
    if (rootKey.byteLength !== 32) throw new Error("Invalid hosted domain root key length.");
    const wraps: HostedDomainRootKeyWrap[] = [kmsWrap];
    for (const target of recipients) {
      wraps.push(await createRecipientWrap({ ...identity, ...target, rootKey }));
    }
    const body = { ...getHostedDomainRootEnvelopeBody(prior), updatedAt: new Date().toISOString(), wraps };
    return await signDomainRootEnvelope(body, config, activeAuthorityAlgorithm(config));
  } finally {
    rootKey.fill(0);
  }
}

interface RewrapBatchInput {
  afterId?: string;
  limit?: number;
  prisma?: PrismaClient;
}

export async function rewrapKmsReadableHostedDomainRootsToActiveRecipientsBatch(input: RewrapBatchInput = {}) {
  const config = getHostedWebCryptoConfig();
  return rewrapDomainRootPage(input, Prisma.sql`((domain IN ('control', 'device') AND status IN ('active', 'decrypt_only'))
    OR (domain = 'ingress' AND status = 'decrypt_only'))`, "KMS-readable recipient migration",
    row => prepareKmsReadableRewrap(row, config));
}

export async function rewrapDecryptOnlyRuntimeHostedDomainRootsBatch(input: RewrapBatchInput = {}) {
  const config = getHostedWebCryptoConfig();
  const target = selectActiveHostedCloudflareAutomationRecipient(config);
  if (activeAuthorityAlgorithm(config) !== "GCP-KMS-ML-DSA-65" || target.publicJwk.kty !== "AKP"
    || config.teeRuntimePublicJwk || config.recoveryPublicJwk) {
    throw new Error("Runtime rewrap requires an ML-DSA authority and a sole ML-KEM automation recipient.");
  }
  return rewrapDomainRootPage(input, Prisma.sql`domain = 'runtime' AND status = 'decrypt_only'`,
    "Decrypt-only runtime recipient migration", row => prepareRuntimeRootRewrap(row, config, target));
}

async function prepareRuntimeRootRewrap(
  row: HostedUserCryptoEnvelopeRow,
  config: HostedWebCryptoConfig,
  target: Pick<ActiveDomainRecipient, "recipientKeyId" | "publicJwk">,
) {
  const envelope = parseHostedDomainRootKeyEnvelope(row.signedEnvelopeJson);
  const [source] = envelope.wraps;
  if (envelope.authoritySignature.alg !== "GCP-KMS-ML-DSA-65" || envelope.wraps.length !== 1
    || source?.kind !== "p256-ecdh-aesgcm" || source.recipient !== "cloudflare-automation-secret") return null;
  if (envelope.domain !== "runtime" || envelope.rootKeyId !== row.rootKeyId || envelope.userId !== row.userId) {
    throw new Error("Runtime root identity differs from its row.");
  }
  await verifyEnvelopeAuthoritySignature(envelope, config);
  const [
    { assertRuntimeRootWrapContext, hostedCryptoSha256, verifyRuntimeRootRewrapReceipt },
    { readHostedExecutionControlClientIfConfigured },
    { readHostedCloudflareCallbackKeyring },
  ] = await Promise.all([
    import("@murphai/cloudflare-hosted-control/runtime-root-rewrap"),
    import("../hosted-execution/control"),
    import("../hosted-execution/environment"),
  ]);
  const capability: RuntimeRootRewrapCapability = {
    operation: "rewrap-decrypt-only-runtime-root", expectedStatus: "decrypt_only",
    domain: envelope.domain, env: config.env, generation: envelope.generation, rootKeyId: envelope.rootKeyId,
    userId: envelope.userId, sourceEnvelopeSha256: hostedCryptoSha256(row.signedEnvelopeJson),
    sourceRecipientKeyId: source.recipientKeyId, targetRecipientKeyId: target.recipientKeyId,
    targetPublicKeySha256: hostedCryptoSha256(hostedRecipientPublicMaterial(target.publicJwk)),
    nonce: randomBytes(32).toString("hex"), expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  assertRuntimeRootWrapContext(source, capability);
  const client = readHostedExecutionControlClientIfConfigured();
  if (!client) throw new Error("Runtime rewrap requires the hosted control client.");
  const keys = readHostedCloudflareCallbackKeyring();
  const response = await client.rewrapDecryptOnlyRuntimeRoot({ capability, envelope });
  const wrap = await verifyRuntimeRootRewrapReceipt(capability, response, keys);
  const body = { ...getHostedDomainRootEnvelopeBody(envelope), updatedAt: new Date().toISOString(), wraps: [wrap] };
  return signDomainRootEnvelope(body, config, "GCP-KMS-ML-DSA-65");
}

async function rewrapDomainRootPage(
  input: RewrapBatchInput, where: Prisma.Sql, reason: string,
  prepare: (row: HostedUserCryptoEnvelopeRow) => Promise<HostedDomainRootKeyEnvelopeV1 | null>,
) {
  const limit = input.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError("Hosted recipient rewrap batch limit must be between 1 and 100.");
  }
  const prisma = input.prisma ?? getPrisma();
  type Snapshot = Omit<HostedUserCryptoEnvelopeRow, "signedEnvelopeJson"> & { signedEnvelopeText: string };
  const rows = await prisma.$queryRaw<Snapshot[]>`
    SELECT id, user_id AS "userId", domain, root_key_id AS "rootKeyId", status,
           signed_envelope_json::text AS "signedEnvelopeText", updated_at AS "updatedAt"
    FROM hosted_user_crypto_envelope
    WHERE ${where}
      ${input.afterId === undefined ? Prisma.empty : Prisma.sql`AND id > ${input.afterId}`}
    ORDER BY id ASC LIMIT ${limit}
  `;
  let rewrapped = 0;
  let skipped = 0;
  for (const snapshot of rows) {
    const row: HostedUserCryptoEnvelopeRow = { ...snapshot, signedEnvelopeJson: JSON.parse(snapshot.signedEnvelopeText) };
    const signed = await prepare(row);
    if (!signed) {
      skipped++;
      continue;
    }
    rewrapped += await prisma.$transaction(async (tx) => {
      await lockDomainRootMigrationTx(tx, row);
      // Compare the database-rendered bytes under both locks, including numeric scale.
      const count = await tx.$executeRaw`
        UPDATE hosted_user_crypto_envelope SET signed_envelope_json = ${JSON.stringify(signed)}::jsonb, updated_at = NOW()
        WHERE id = ${row.id} AND status = ${row.status}::hosted_crypto_envelope_status
          AND user_id = ${row.userId} AND domain = ${row.domain}::hosted_crypto_domain AND root_key_id = ${row.rootKeyId}
          AND signed_envelope_json::text COLLATE "C" = ${snapshot.signedEnvelopeText}
      `;
      if (count === 1) {
        await recordHostedCryptoAuditTx({
          action: "rewrap", actor: "web", domain: row.domain, reason,
          recipientKinds: signed.wraps.map(wrap => wrap.recipient), rootKeyId: row.rootKeyId, tx, userId: row.userId,
        });
      }
      return count;
    });
  }
  return { scanned: rows.length, rewrapped, skipped, conflicts: rows.length - rewrapped - skipped, nextAfterId: rows.at(-1)?.id ?? null };
}

async function createRecipientWrap(input: ActiveDomainRecipient & {
  domain: HostedCryptoDomain;
  env: string;
  rootKey: Uint8Array;
  rootKeyId: string;
  userId: string;
}): Promise<HostedRecipientWrappedDomainRootKey> {
  const encryptionContext = buildHostedDomainRootWrapContext({
    domain: input.domain,
    env: input.env,
    recipient: input.recipient,
    rootKeyId: input.rootKeyId,
    userId: input.userId,
  });
  return wrapHostedDomainRootKeyForRecipient({
    encryptionContext,
    recipient: input.recipient,
    recipientKeyId: input.recipientKeyId,
    recipientPublicJwk: input.publicJwk,
    rootKey: input.rootKey,
    teePolicyId: input.teePolicyId ?? null,
  });
}

async function unwrapEnvelopeForWeb(input: {
  envelope: HostedDomainRootKeyEnvelopeV1;
  signal?: AbortSignal;
}): Promise<Uint8Array> {
  input.signal?.throwIfAborted();
  const config = getHostedWebCryptoConfig();
  await verifyEnvelopeAuthoritySignature(input.envelope, config);
  const recipient = kmsRecipientForDomain(input.envelope.domain);
  if (!recipient) {
    throw new Error(
      `Web has no KMS recipient for hosted ${input.envelope.domain} roots.`,
    );
  }
  const wrap = findHostedDomainRootWrap({ envelope: input.envelope, recipient });
  if (!wrap || wrap.kind !== "gcp-kms") {
    throw new Error(
      `Hosted ${input.envelope.domain} root envelope is missing ${recipient} wrap.`,
    );
  }
  assertExpectedGcpKmsWrap({ envelope: input.envelope, recipient, wrap }, config);
  input.signal?.throwIfAborted();
  // Never cache row status, an active-root alias, or a preparation token. The
  // complete verified envelope includes member/domain/root identity, generation,
  // every wrap/context and signature. Configuration and KMS-client ownership
  // prevent reuse across local signing/wrapping/provider configuration changes.
  const identity = input.envelope.domain === "ingress"
    ? createHash("sha256").update(JSON.stringify([
        config.env,
        config.webWrapKmsKeyName,
        config.authorityVerifyKeyring,
        input.envelope,
      ])).digest("hex")
    : null;
  if (identity) {
    const cached = readCachedHostedIngressRootKey({ identity, kmsClient: config.gcpKms });
    if (cached) return cached;
  }
  const decrypted = await config.gcpKms.decrypt({
    additionalAuthenticatedData: wrap.additionalAuthenticatedData,
    ciphertext: wrap.ciphertextBlob,
    keyName: wrap.kmsKeyName,
    signal: input.signal,
  });
  try {
    input.signal?.throwIfAborted();
    if (decrypted.plaintext.byteLength !== 32) {
      throw new Error(
        `Hosted ${input.envelope.domain} root GCP KMS decrypt returned invalid root length.`,
      );
    }
    if (identity) {
      cacheHostedIngressRootKey({
        identity,
        kmsClient: config.gcpKms,
        rootKey: decrypted.plaintext,
      });
    }
    return decrypted.plaintext;
  } catch (error) {
    decrypted.plaintext.fill(0);
    throw error;
  }
}

function verifyEnvelopeAuthoritySignature(
  envelope: HostedDomainRootKeyEnvelopeV1,
  config: HostedWebCryptoConfig = getHostedWebCryptoConfig(),
): Promise<void> {
  const publicKeyPem = selectHostedAuthorityVerifyPublicKeyPem({
    keyring: config.authorityVerifyKeyring,
    keyVersionName: envelope.authoritySignature.keyVersionName,
  });
  return assertValidAuthoritySignature(envelope, publicKeyPem);
}

async function assertValidAuthoritySignature(
  envelope: HostedDomainRootKeyEnvelopeV1,
  publicKeyPem: string,
): Promise<void> {
  const valid = await verifyHostedDomainRootEnvelopeSignatureWithPublicKey({
    envelope,
    publicKeyPem,
  });
  if (!valid) {
    throw new Error(
      "Hosted domain root envelope authority signature verification failed.",
    );
  }
}

function assertExpectedGcpKmsWrap(input: {
  envelope: HostedDomainRootKeyEnvelopeV1;
  recipient: HostedCryptoKmsRecipientKind;
  wrap: HostedGcpKmsWrappedDomainRootKey;
}, config: HostedWebCryptoConfig): void {
  if (input.wrap.kmsKeyName !== config.webWrapKmsKeyName) {
    throw new Error(
      `Hosted ${input.envelope.domain} root envelope uses an unexpected GCP KMS key.`,
    );
  }
  const expectedContext = buildHostedDomainRootWrapContext({
    domain: input.envelope.domain,
    env: config.env,
    recipient: input.recipient,
    rootKeyId: input.envelope.rootKeyId,
    userId: input.envelope.userId,
  });
  const expectedAad = serializeAdditionalAuthenticatedData(expectedContext);
  if (input.wrap.additionalAuthenticatedData !== expectedAad) {
    throw new Error(
      "Hosted domain root KMS AAD mismatch.",
    );
  }
  if (
    serializeAdditionalAuthenticatedData(input.wrap.encryptionContext)
    !== serializeAdditionalAuthenticatedData(expectedContext)
  ) {
    throw new Error(
      "Hosted domain root KMS encryption context mismatch.",
    );
  }
}

async function readActiveHostedDomainRootRows(input: {
  domains: readonly HostedCryptoDomain[];
  prisma: HostedCryptoClient;
  userId: string;
}): Promise<ReadonlyMap<HostedCryptoDomain, HostedUserCryptoEnvelopeRow>> {
  if (input.domains.length === 0) {
    return new Map();
  }
  // The active user/domain unique index bounds this snapshot to four rows.
  const rows = await input.prisma.$queryRaw<HostedUserCryptoEnvelopeRow[]>`
    SELECT
      id,
      user_id AS "userId",
      domain::text AS domain,
      root_key_id AS "rootKeyId",
      status::text AS status,
      signed_envelope_json AS "signedEnvelopeJson",
      updated_at AS "updatedAt"
    FROM hosted_user_crypto_envelope
    WHERE user_id = ${input.userId}
      AND domain = ANY(${input.domains}::hosted_crypto_domain[])
      AND status = 'active'::hosted_crypto_envelope_status
    LIMIT ${input.domains.length}
  `;
  return new Map(rows.map((row) => [row.domain, row]));
}

async function acquireHostedDomainRootAuthorityLockTx(input: {
  domain: HostedCryptoDomain;
  tx: Pick<Prisma.TransactionClient, "$executeRaw">;
  userId: string;
}): Promise<void> {
  await input.tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtext(${input.userId}), hashtext(${input.domain}))
  `;
}

async function readActiveHostedDomainRootEnvelopeRow(input: {
  domain: HostedCryptoDomain;
  tx: HostedCryptoClient;
  userId: string;
}): Promise<HostedUserCryptoEnvelopeRow | null> {
  const rows = await input.tx.$queryRaw<HostedUserCryptoEnvelopeRow[]>`
    SELECT
      id,
      user_id AS "userId",
      domain::text AS domain,
      root_key_id AS "rootKeyId",
      status::text AS status,
      signed_envelope_json AS "signedEnvelopeJson",
      updated_at AS "updatedAt"
    FROM hosted_user_crypto_envelope
    WHERE user_id = ${input.userId}
      AND domain = ${input.domain}::hosted_crypto_domain
      AND status = 'active'::hosted_crypto_envelope_status
    ORDER BY created_at DESC
    LIMIT 1
  `;
  return rows[0] ?? null;
}

/**
 * Holds the same transaction-scoped authority lock used by root provisioning,
 * then returns the exact active root id. This is a metadata-only revalidation
 * boundary: it performs no envelope verification, provider request, or KMS
 * unwrap and is intended for callers that already prepared the verified root
 * before opening their transaction.
 */
export async function lockAndReadActiveHostedDomainRootKeyIdTx(input: {
  domain: HostedCryptoDomain;
  tx: Pick<Prisma.TransactionClient, "$executeRaw" | "$queryRaw">;
  userId: string;
}): Promise<string | null> {
  await acquireHostedDomainRootAuthorityLockTx(input);
  const rows = await input.tx.$queryRaw<Array<{ rootKeyId: string }>>`
    SELECT root_key_id AS "rootKeyId"
    FROM hosted_user_crypto_envelope
    WHERE user_id = ${input.userId}
      AND domain = ${input.domain}::hosted_crypto_domain
      AND status = 'active'::hosted_crypto_envelope_status
    ORDER BY created_at DESC
    LIMIT 1
  `;
  return rows[0]?.rootKeyId ?? null;
}

async function readDecryptableHostedDomainRootEnvelopeRow(input: {
  domain: HostedCryptoDomain;
  rootKeyId: string;
  tx: HostedCryptoClient;
  userId: string;
}): Promise<HostedUserCryptoEnvelopeRow | null> {
  const rows = await input.tx.$queryRaw<HostedUserCryptoEnvelopeRow[]>`
    SELECT
      id,
      user_id AS "userId",
      domain::text AS domain,
      root_key_id AS "rootKeyId",
      status::text AS status,
      signed_envelope_json AS "signedEnvelopeJson",
      updated_at AS "updatedAt"
    FROM hosted_user_crypto_envelope
    WHERE user_id = ${input.userId}
      AND domain = ${input.domain}::hosted_crypto_domain
      AND root_key_id = ${input.rootKeyId}
      AND status IN ('active'::hosted_crypto_envelope_status, 'decrypt_only'::hosted_crypto_envelope_status)
    ORDER BY created_at DESC
    LIMIT 1
  `;
  return rows[0] ?? null;
}

async function readDecryptableHostedDomainRootEnvelopeRows(input: {
  prisma: HostedCryptoClient;
  references: readonly HostedDomainRootReference[];
}): Promise<HostedUserCryptoEnvelopeRow[]> {
  return input.prisma.hostedUserCryptoEnvelope.findMany({
    where: {
      OR: input.references.map((reference) => ({
        domain: reference.domain,
        rootKeyId: reference.rootKeyId,
        userId: reference.userId,
      })),
      status: {
        in: ["active", "decrypt_only"],
      },
    },
    select: {
      domain: true,
      id: true,
      rootKeyId: true,
      signedEnvelopeJson: true,
      status: true,
      updatedAt: true,
      userId: true,
    },
  });
}

export async function readActiveHostedDomainRootEnvelopeOrThrow(input: {
  domain: HostedCryptoDomain;
  prisma?: HostedCryptoClient;
  userId: string;
}): Promise<HostedDomainRootKeyEnvelopeV1> {
  return (await readActiveHostedDomainRootEnvelopeRecordOrThrow(input)).envelope;
}

async function readActiveHostedDomainRootEnvelopeRecordOrThrow(input: {
  domain: HostedCryptoDomain;
  prisma?: HostedCryptoClient;
  userId: string;
}): Promise<VerifiedHostedDomainRootEnvelopeRecord> {
  const prisma = input.prisma ?? getPrisma();
  const row = await readActiveHostedDomainRootEnvelopeRow({
    domain: input.domain,
    tx: prisma,
    userId: input.userId,
  });
  return verifyHostedDomainRootEnvelopeRecord(row, input);
}

async function verifyHostedDomainRootEnvelopeRecord(
  row: HostedUserCryptoEnvelopeRow | null,
  input: { domain: HostedCryptoDomain; userId: string },
): Promise<VerifiedHostedDomainRootEnvelopeRecord> {
  if (!row) {
    throw new HostedDomainRootEnvelopeUnavailableError({
      domain: input.domain,
    });
  }
  return {
    envelope: await parseAssertAndVerifyEnvelope(row, input),
    rootKeyId: row.rootKeyId,
    status: row.status,
    updatedAt: normalizeHostedCryptoRowTimestamp(row.updatedAt, "Hosted domain root envelope updatedAt"),
  };
}

export async function readHostedDomainRootEnvelopeByRootKeyIdOrThrow(input: {
  domain: HostedCryptoDomain;
  prisma?: HostedCryptoClient;
  rootKeyId: string;
  userId: string;
}): Promise<HostedDomainRootKeyEnvelopeV1> {
  const prisma = input.prisma ?? getPrisma();
  const row = await readDecryptableHostedDomainRootEnvelopeRow({
    domain: input.domain,
    rootKeyId: input.rootKeyId,
    tx: prisma,
    userId: input.userId,
  });
  if (!row) {
    throw new HostedDomainRootEnvelopeUnavailableError({
      domain: input.domain,
    });
  }
  return parseAssertAndVerifyEnvelope(row, input);
}

async function parseAssertAndVerifyEnvelope(
  row: HostedUserCryptoEnvelopeRow,
  expected: { domain: HostedCryptoDomain; rootKeyId?: string | null; userId: string },
  config?: HostedWebCryptoConfig,
): Promise<HostedDomainRootKeyEnvelopeV1> {
  let envelope: HostedDomainRootKeyEnvelopeV1;
  try {
    envelope = parseHostedDomainRootKeyEnvelope(row.signedEnvelopeJson);
    if (envelope.userId !== expected.userId || envelope.domain !== expected.domain) {
      throw new Error("Hosted domain root envelope row does not match requested user/domain.");
    }
    if (expected.rootKeyId && envelope.rootKeyId !== expected.rootKeyId) {
      throw new Error("Hosted domain root envelope row does not match requested rootKeyId.");
    }
    if (envelope.rootKeyId !== row.rootKeyId) {
      throw new Error("Hosted domain root envelope row rootKeyId mismatch.");
    }
  } catch (error) {
    throw new Error(
      error instanceof Error
        ? error.message
        : "Hosted domain root envelope is structurally invalid.",
      { cause: error },
    );
  }
  await verifyEnvelopeAuthoritySignature(envelope, config);
  return envelope;
}

function createHostedDomainRootReferenceKey(
  reference: Pick<HostedDomainRootReference, "domain" | "rootKeyId" | "userId">,
): string {
  return `${reference.userId}|${reference.domain}|${reference.rootKeyId}`;
}

async function recordHostedCryptoAuditTx(input: {
  action: string;
  actor: string;
  domain: HostedCryptoDomain;
  reason: string;
  recipientKinds: readonly HostedCryptoRecipientKind[];
  rootKeyId: string;
  tx: HostedCryptoTx;
  userId: string;
}): Promise<void> {
  await input.tx.$executeRaw`
    INSERT INTO hosted_user_crypto_audit (
      id,
      user_id,
      domain,
      root_key_id,
      action,
      actor,
      reason,
      recipient_kinds_json
    ) VALUES (
      ${crypto.randomUUID()},
      ${input.userId},
      ${input.domain}::hosted_crypto_domain,
      ${input.rootKeyId},
      ${input.action},
      ${input.actor},
      ${input.reason},
      ${JSON.stringify(input.recipientKinds)}::jsonb
    )
  `;
}

function kmsRecipientForDomain(domain: HostedCryptoDomain): HostedCryptoKmsRecipientKind | null {
  switch (domain) {
    case "control":
      return "web-control-kms";
    case "device":
      return "web-device-kms";
    case "ingress":
      return "web-ingress-kms";
    case "runtime":
      return null;
  }
}

function createHostedRuntimeCryptoContextVersion(input: {
  ingress: VerifiedHostedDomainRootEnvelopeRecord;
  runtime?: VerifiedHostedDomainRootEnvelopeRecord;
  userId: string;
}): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify({
    cryptoPolicyVersion: HOSTED_RUNTIME_CRYPTO_CONTEXT_POLICY_VERSION,
    ingressRootKeyId: input.ingress.envelope.rootKeyId,
    ingressSignedAt: input.ingress.envelope.authoritySignature.signedAt,
    ingressStatus: input.ingress.status,
    ingressUpdatedAt: input.ingress.updatedAt,
    runtimeRootKeyId: input.runtime?.envelope.rootKeyId,
    runtimeSignedAt: input.runtime?.envelope.authoritySignature.signedAt,
    runtimeStatus: input.runtime?.status,
    runtimeUpdatedAt: input.runtime?.updatedAt,
    schema: "murph.hosted-runtime-crypto-context.version.v1",
    userId: input.userId,
  }));
  return `hccv_${hash.digest("hex").slice(0, 32)}`;
}

function normalizeHostedCryptoRowTimestamp(value: Date | string, label: string): string {
  const timestampMs = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(timestampMs)) {
    throw new Error(`${label} is invalid.`);
  }
  return new Date(timestampMs).toISOString();
}

function hasPrismaTransactionRoot(
  value: HostedCryptoClient,
): value is HostedCryptoClient & HostedCryptoTransactionRoot {
  const record = value as Record<string, unknown>;
  return typeof record.$transaction === "function";
}
