import { generateKeyPairSync } from "node:crypto";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";

import {
  generateHostedUserRecipientMlKem768KeyPair,
  HOSTED_AUTHORITY_STANDBY_KEYRING_ERROR,
  HOSTED_CLOUDFLARE_PUBLIC_STANDBY_KEYRING_ERROR,
  HOSTED_CLOUDFLARE_PRIVATE_STANDBY_KEYRING_ERROR,
  HOSTED_CRYPTO_COMPLETE_STANDBY_PRELOAD_ERROR,
} from "@murphai/runtime-state";
import { describe, expect, it } from "vitest";

import {
  assertHostedCryptoStandbyEnv,
  HOSTED_CLOUDFLARE_PRIVATE_KEY_WEB_RUNTIME_ERROR,
  HOSTED_CLOUDFLARE_PRIVATE_WEB_RUNTIME_ERROR,
  listHostedCryptoStandbyEnvErrors,
} from "../scripts/check-hosted-crypto-standby-env";

const standbyPem = generateKeyPairSync("ml-dsa-65").publicKey.export({ format: "pem", type: "spki" });
const standbyPublicJwk = generateKeyPairSync("ml-kem-768").publicKey.export({ format: "jwk" });

describe("hosted crypto standby environment preflight", () => {
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecPublic = JSON.stringify(ec.publicKey.export({ format: "jwk" }));
  const ecPem = ec.publicKey.export({ format: "pem", type: "spki" });
  it.each([
    ["HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_JWK", ecPublic],
    ["HOSTED_CRYPTO_TEE_RUNTIME_PUBLIC_JWK", ecPublic],
    ["HOSTED_CRYPTO_RECOVERY_PUBLIC_JWK", ecPublic],
    ["HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK", JSON.stringify(ec.privateKey.export({ format: "jwk" }))],
    ["HOSTED_CRYPTO_AUTHORITY_SIGN_PUBLIC_KEY_PEM", ecPem],
    ["HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM", ecPem],
  ])("rejects an active EC key in %s before build", async (field, value) => {
    await expect(assertHostedCryptoStandbyEnv({ [field]: value })).rejects.toThrow(field);
  });

  it("rejects HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK in the Web runtime without echoing key material", async () => {
    const mlKemPrivate = JSON.stringify(generateKeyPairSync("ml-kem-768").privateKey.export({ format: "jwk" }));
    for (const value of [mlKemPrivate, "private-json-canary"]) {
      expect(await listHostedCryptoStandbyEnvErrors({
        HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK: value,
      })).toEqual([HOSTED_CLOUDFLARE_PRIVATE_KEY_WEB_RUNTIME_ERROR]);
    }
  });

  it("accepts structurally valid Web standby keyrings", async () => {
    await expect(listHostedCryptoStandbyEnvErrors({
      HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM: standbyPem.replaceAll("\n", "\\n"),
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_JWK: JSON.stringify(standbyPublicJwk),
      HOSTED_CRYPTO_TEE_RUNTIME_PUBLIC_JWK: JSON.stringify(standbyPublicJwk),
      HOSTED_CRYPTO_RECOVERY_PUBLIC_JWK: JSON.stringify(standbyPublicJwk),
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID:
        "cloudflare-automation:v1",
      HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON: JSON.stringify({
        "authority-v2": {
          publicKeyPem:
            standbyPem,
          status: "verify_only",
        },
      }),
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON:
        JSON.stringify({
          "cloudflare-automation:v2": {
            publicJwk: standbyPublicJwk,
            recipient: "cloudflare-automation-secret",
            recipientKeyId: "cloudflare-automation:v2",
            status: "disabled",
          },
        }),
      HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION: "authority-v1",
    })).resolves.toEqual([]);
  });

  it.each([
    ["HOSTED_CRYPTO_TEE_RUNTIME", "tee-runtime-attested"],
    ["HOSTED_CRYPTO_RECOVERY", "recovery-offline"],
  ])("checks the %s standby ring before build", async (prefix, recipient) => {
    const field = `${prefix}_PUBLIC_KEYRING_JSON`;
    const { publicKeyJwk } = await generateHostedUserRecipientMlKem768KeyPair();
    const entry = { publicJwk: publicKeyJwk, recipient, status: "disabled" };
    const check = (value: string) => assertHostedCryptoStandbyEnv({ [field]: value, [`${prefix}_KEY_ID`]: "current" });
    await expect(check(JSON.stringify({ next: entry }))).resolves.toBeUndefined();
    for (const value of [
      "{", JSON.stringify({ current: entry }), JSON.stringify({ next: { ...entry, publicJwk: {} } }),
      JSON.stringify({ next: { ...entry, recipient: "cloudflare-automation-secret" } }),
      JSON.stringify({ next: { ...entry, status: "active" } }),
    ]) await expect(check(value)).rejects.toThrow(field);
  });

  it("fails with a field-only error before a malformed Vercel ring can build", async () => {
    const errors = await listHostedCryptoStandbyEnvErrors({
      HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON:
        '{"vercel-keyring-secret-canary"',
    });

    expect(errors).toEqual([HOSTED_AUTHORITY_STANDBY_KEYRING_ERROR]);
    expect(errors.join(" ")).not.toContain("vercel-keyring-secret-canary");
  });

  it("rejects a private keyring in the Web runtime", async () => {
    const errors = await listHostedCryptoStandbyEnvErrors({
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON:
        "web-private-keyring-secret-canary",
    });

    expect(errors).toEqual([HOSTED_CLOUDFLARE_PRIVATE_WEB_RUNTIME_ERROR]);
    expect(errors.join(" ")).not.toContain("web-private-keyring-secret-canary");
  });

  it("rejects sibling private material from Web public-ring payloads", async () => {
    const standbyRecipient = await generateHostedUserRecipientMlKem768KeyPair();
    const publicRingWithPrivateSibling = JSON.stringify({
      "cloudflare-automation:v2": {
        privateJwk: { d: "web-public-ring-private-canary" },
        publicJwk: standbyRecipient.publicKeyJwk,
        recipient: "cloudflare-automation-secret",
        status: "disabled",
      },
    });
    const normalErrors = await listHostedCryptoStandbyEnvErrors({
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID:
        "cloudflare-automation:v1",
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON:
        publicRingWithPrivateSibling,
    });
    const completeErrors = await listHostedCryptoStandbyEnvErrors({
      HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON: JSON.stringify({
        "authority-v2": {
          publicKeyPem:
            standbyPem,
          status: "verify_only",
        },
      }),
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID:
        "cloudflare-automation:v1",
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON:
        JSON.stringify({
          "cloudflare-automation:v2": {
            privateJwk: standbyRecipient.privateKeyJwk,
            recipient: "cloudflare-automation-secret",
            status: "decrypt_only",
          },
        }),
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON:
        publicRingWithPrivateSibling,
      HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION: "authority-v1",
      HOSTED_CRYPTO_STANDBY_AUTHORITY_KEY_VERSION: "authority-v2",
      HOSTED_CRYPTO_STANDBY_CLOUDFLARE_AUTOMATION_KEY_ID:
        "cloudflare-automation:v2",
    }, { requireCompletePreload: true });

    expect(normalErrors).toEqual([
      HOSTED_CLOUDFLARE_PUBLIC_STANDBY_KEYRING_ERROR,
    ]);
    expect(completeErrors).toEqual([
      HOSTED_CLOUDFLARE_PUBLIC_STANDBY_KEYRING_ERROR,
    ]);
    expect([...normalErrors, ...completeErrors].join(" ")).not.toContain(
      "web-public-ring-private-canary",
    );
  });

  it("rejects private material hidden by duplicate raw JSON members", async () => {
    const standbyRecipient = await generateHostedUserRecipientMlKem768KeyPair();
    const publicJwkJson = JSON.stringify(standbyRecipient.publicKeyJwk);
    const safeEntry = `{"publicJwk":${publicJwkJson},"recipient":"cloudflare-automation-secret","status":"disabled"}`;
    const rawPublicRings = [
      `{"cloudflare-automation:v2":{"privateJwk":{"d":"duplicate-json-private-canary"},"publicJwk":${publicJwkJson},"recipient":"cloudflare-automation-secret","status":"disabled"},"cloudflare-automation:v2":${safeEntry}}`,
      `{"cloudflare-automation:v2":{"publicJwk":{"d":"duplicate-json-private-canary"},"publicJwk":${publicJwkJson},"recipient":"cloudflare-automation-secret","status":"disabled"}}`,
    ];
    const completeBase = {
      HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON: JSON.stringify({
        "authority-v2": {
          publicKeyPem:
            standbyPem,
          status: "verify_only",
        },
      }),
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID:
        "cloudflare-automation:v1",
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON:
        JSON.stringify({
          "cloudflare-automation:v2": {
            privateJwk: standbyRecipient.privateKeyJwk,
            recipient: "cloudflare-automation-secret",
            status: "decrypt_only",
          },
        }),
      HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION: "authority-v1",
      HOSTED_CRYPTO_STANDBY_AUTHORITY_KEY_VERSION: "authority-v2",
      HOSTED_CRYPTO_STANDBY_CLOUDFLARE_AUTOMATION_KEY_ID:
        "cloudflare-automation:v2",
    };

    for (const rawPublicRing of rawPublicRings) {
      const normalErrors = await listHostedCryptoStandbyEnvErrors({
        HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID:
          "cloudflare-automation:v1",
        HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON: rawPublicRing,
      });
      const completeErrors = await listHostedCryptoStandbyEnvErrors({
        ...completeBase,
        HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON:
          rawPublicRing,
      }, { requireCompletePreload: true });

      expect(normalErrors).toEqual([
        HOSTED_CLOUDFLARE_PUBLIC_STANDBY_KEYRING_ERROR,
      ]);
      expect(completeErrors).toEqual([
        HOSTED_CLOUDFLARE_PUBLIC_STANDBY_KEYRING_ERROR,
      ]);
      expect([...normalErrors, ...completeErrors].join(" ")).not.toContain(
        "duplicate-json-private-canary",
      );
    }
  });

  it.each([
    [
      "an active public standby",
      {
        "cloudflare-automation:v2": {
          publicJwk: standbyPublicJwk,
          recipient: "cloudflare-automation-secret",
          status: "active",
        },
      },
    ],
    [
      "a public standby missing a coordinate",
      {
        "cloudflare-automation:v2": {
          publicJwk: {
            crv: "P-256",
            kty: "EC",
            x: "public-x",
          },
          recipient: "cloudflare-automation-secret",
          status: "disabled",
        },
      },
    ],
  ])("rejects %s before a Vercel build", async (_name, keyring) => {
    await expect(listHostedCryptoStandbyEnvErrors({
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON:
        JSON.stringify(keyring),
    })).resolves.toEqual([HOSTED_CLOUDFLARE_PUBLIC_STANDBY_KEYRING_ERROR]);
  });

  it("rejects a public standby that collides with the active recipient", async () => {
    await expect(listHostedCryptoStandbyEnvErrors({
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID:
        "cloudflare-automation:v1",
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON:
        JSON.stringify({
          "cloudflare-automation:v1": {
            publicJwk: standbyPublicJwk,
            recipient: "cloudflare-automation-secret",
            status: "disabled",
          },
        }),
    })).resolves.toEqual([HOSTED_CLOUDFLARE_PUBLIC_STANDBY_KEYRING_ERROR]);
  });

  it("requires and matches all three payloads for pre-mutation acceptance", async () => {
    await expect(
      assertHostedCryptoStandbyEnv({}, { requireCompletePreload: true }),
    ).rejects.toThrow(HOSTED_CRYPTO_COMPLETE_STANDBY_PRELOAD_ERROR);

    const standbyRecipient = await generateHostedUserRecipientMlKem768KeyPair();
    const authorityPublicKeyPem = await generateAuthoritySigningPublicKeyPem();
    const completeEnv = {
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID:
        "cloudflare-automation:v1",
      HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON: JSON.stringify({
        "authority-v2": {
          publicKeyPem: authorityPublicKeyPem,
          status: "verify_only",
        },
      }),
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON:
        JSON.stringify({
          "cloudflare-automation:v2": {
            privateJwk: standbyRecipient.privateKeyJwk,
            recipient: "cloudflare-automation-secret",
            status: "decrypt_only",
          },
        }),
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON:
        JSON.stringify({
          "cloudflare-automation:v2": {
            publicJwk: standbyRecipient.publicKeyJwk,
            recipient: "cloudflare-automation-secret",
            status: "disabled",
          },
        }),
      HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION: "authority-v1",
      HOSTED_CRYPTO_STANDBY_AUTHORITY_KEY_VERSION: "authority-v2",
      HOSTED_CRYPTO_STANDBY_CLOUDFLARE_AUTOMATION_KEY_ID:
        "cloudflare-automation:v2",
    };
    await expect(
      assertHostedCryptoStandbyEnv(
        completeEnv,
        { requireCompletePreload: true },
      ),
    ).resolves.toBeUndefined();

    for (const [field, raw] of [
      ["HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON", completeEnv.HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON],
      ["HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK", JSON.stringify(standbyRecipient.privateKeyJwk)],
    ] as const) {
      const atLimit = raw + " ".repeat(5120 - Buffer.byteLength(raw));
      const preload = (value: string) => assertHostedCryptoStandbyEnv({ ...completeEnv, [field]: value }, { requireCompletePreload: true });
      await expect(preload(atLimit)).resolves.toBeUndefined();
      await expect(preload(atLimit + " ")).rejects.toThrow(`${field} exceeds the 5120-byte Worker variable limit`);
    }

    const invalidAuthorityErrors =
      await listHostedCryptoStandbyEnvErrors({
        ...completeEnv,
        HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON: JSON.stringify({
          "authority-v2": {
            publicKeyPem:
              "-----BEGIN PUBLIC KEY-----\noperator-private-canary\n-----END PUBLIC KEY-----",
            status: "verify_only",
          },
        }),
      }, { requireCompletePreload: true });
    const invalidPrivateErrors =
      await listHostedCryptoStandbyEnvErrors({
        ...completeEnv,
        HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON:
          JSON.stringify({
            "cloudflare-automation:v2": {
              privateJwk: {
                ...standbyRecipient.privateKeyJwk,
                d: "operator-private-canary",
              },
              recipient: "cloudflare-automation-secret",
              status: "decrypt_only",
            },
          }),
      }, { requireCompletePreload: true });
    expect(invalidAuthorityErrors).toEqual([
      HOSTED_AUTHORITY_STANDBY_KEYRING_ERROR,
    ]);
    expect(invalidPrivateErrors).toEqual([
      HOSTED_CLOUDFLARE_PRIVATE_STANDBY_KEYRING_ERROR,
    ]);
    expect([...invalidAuthorityErrors, ...invalidPrivateErrors].join(" "))
      .not.toContain("operator-private-canary");
  });

  it("runs the standby check before the production Next build", async () => {
    const packageJson = await readFile("apps/web/package.json", "utf8");
    expect(packageJson).toContain(
      '"prebuild": "pnpm --dir ../../packages/runtime-state build"',
    );

    const preflightIndex = packageJson.indexOf("pnpm hosted-crypto:env-check");
    const nextBuildIndex = packageJson.indexOf(
      "bash scripts/run-production-next-build.sh",
    );

    expect(preflightIndex).toBeGreaterThan(-1);
    expect(nextBuildIndex).toBeGreaterThan(preflightIndex);
  });
});

async function generateAuthoritySigningPublicKeyPem(): Promise<string> {
  const keyPair = await crypto.subtle.generateKey(
    "ML-DSA-65",
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in keyPair)) throw new Error("Expected a key pair.");
  const spki = await crypto.subtle.exportKey("spki", keyPair.publicKey);
  const base64 = Buffer.from(spki).toString("base64");
  return `-----BEGIN PUBLIC KEY-----\n${base64}\n-----END PUBLIC KEY-----`;
}
