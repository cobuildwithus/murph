import { createHash } from "node:crypto";
import { COSEALG, isoCBOR } from "@simplewebauthn/server/helpers";
import { afterEach, expect, it, vi } from "vitest";
import { GET } from "../app/api/settings/approval-passkeys/route";
import { requireHostedAppSessionFromRequest } from "../src/lib/hosted-onboarding/app-session";
import { encryptHostedWebNullableString } from "../src/lib/hosted-web/encryption";
import { getPrisma } from "../src/lib/prisma";
import { createApprovalRecoveryOptions, recoverApprovalPasskey } from "../src/lib/sensitive-actions/passkey-recovery";
import { readHostedSecureApprovalStatus } from "../src/lib/sensitive-actions/secure-approval-status";
import { authenticator } from "./approval-webauthn-fixture";

const fixture = vi.hoisted(() => ({ memberId: "status-member", row: vi.fn(), createChallenge: vi.fn(), findChallenge: vi.fn() }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({
  hostedMemberApprovalCredentials: { findUnique: fixture.row },
  hostedSensitiveActionChallenge: { create: fixture.createChallenge, findUnique: fixture.findChallenge },
  hostedAuthRecord: { findUnique: async () => ({ memberId: fixture.memberId }) },
}) }));
vi.mock("../src/lib/hosted-onboarding/app-session", () => ({
  requireHostedAppSessionFromRequest: async () => ({
    member: { id: fixture.memberId }, sessionId: "status-session", authProof: {}, primaryAuthenticatedAt: new Date(),
  }),
}));
vi.mock("../src/lib/better-auth/primary-factor", () => ({ readHostedPrimaryAuthenticationFactor: async () => "phone" }));

const rsa = authenticator(undefined, undefined, COSEALG.RS256).credential;
const approved = authenticator().credential;
const corrupt = { ...rsa, id: Buffer.from("corrupt-credential").toString("base64url"), publicKey: "_w" };
const zeroRsa = { ...rsa, publicKey: Buffer.from(isoCBOR.encode(new Map<number, number | Uint8Array>([
  [1, 3], [3, COSEALG.RS256], [-1, Buffer.alloc(256)], [-2, Buffer.alloc(3)],
]))).toString("base64url") };
const settings = () => GET(new Request("https://www.withmurph.ai/api/settings/approval-passkeys"));
const status = () => readHostedSecureApprovalStatus({ memberId: fixture.memberId, prisma: getPrisma() });
const encrypt = (field: string, value: string) => encryptHostedWebNullableString({ field, memberId: fixture.memberId, value });
const storedCredentials = (credentials: typeof rsa[]) => encrypt("hosted-member-approval-credentials.v1", JSON.stringify(credentials));
afterEach(() => vi.unstubAllEnvs());

it.each([
  { name: "absent row", stored: null, saved: false, method: "initial" },
  { name: "RSA only", stored: [rsa], saved: false, method: "initial" },
  { name: "RSA with saved key", stored: [rsa], saved: true, method: "recovery" },
  { name: "mixed algorithms", stored: [rsa, approved], saved: false, method: "passkey" },
  { name: "RSA and corrupt CBOR", stored: [rsa, corrupt], saved: false, method: undefined },
  { name: "approved and corrupt CBOR", stored: [approved, corrupt], saved: true, method: undefined },
  { name: "all-zero RSA without a saved key", stored: [zeroRsa], saved: false, method: undefined },
  { name: "empty aggregate", stored: [], saved: false, method: undefined },
])("reports the available approval method for $name", async ({ stored, saved, method }) => {
  fixture.row.mockResolvedValue(stored === null ? null : {
    credentialsEncrypted: await storedCredentials(stored),
    recoveryHashEncrypted: saved ? "saved-hash" : null,
  });
  expect((await status()).method).toBe(method);
  expect(await (await settings()).json()).toEqual({
    configured: method === "passkey", initialEnrollmentAllowed: method === "initial",
  });
});

it("omits retired IDs during recovery, rejects their reuse, and rejects corruption at both recovery steps", async () => {
  vi.stubEnv("HOSTED_APPROVAL_PASSKEY_ENROLLMENT_ENABLED", "true");
  vi.stubEnv("HOSTED_ONBOARDING_PUBLIC_BASE_URL", "https://www.withmurph.ai");
  const key = Buffer.alloc(32, 5).toString("base64url");
  const recoveryHashEncrypted = await encrypt("hosted-member-approval-recovery.v1", createHash("sha256").update(key).digest("hex"));
  fixture.row.mockResolvedValue({ credentialsEncrypted: await storedCredentials([rsa]), recoveryHashEncrypted });
  const request = new Request("https://www.withmurph.ai/api/settings/approval-passkeys/recovery/options");
  const input = { key, prisma: getPrisma(), request, session: await requireHostedAppSessionFromRequest(request) };
  const { options, token } = await createApprovalRecoveryOptions(input);
  expect(options.excludeCredentials).toEqual([]);
  fixture.findChallenge.mockResolvedValue(fixture.createChallenge.mock.lastCall![0].data);
  const replacement = authenticator();
  const duplicate = replacement.registration(true, options.challenge, { ...replacement.credential, id: rsa.id });
  await expect(recoverApprovalPasskey({ ...input, token, response: duplicate })).rejects.toMatchObject({ code: "APPROVAL_RECOVERY_INVALID" });

  fixture.row.mockResolvedValue({ credentialsEncrypted: await storedCredentials([approved, corrupt]), recoveryHashEncrypted });
  const response = replacement.registration(true, options.challenge);
  await expect(recoverApprovalPasskey({ ...input, token, response })).rejects.toMatchObject({ code: "APPROVAL_RECOVERY_INVALID" });
  await expect(createApprovalRecoveryOptions(input)).rejects.toMatchObject({ code: "APPROVAL_RECOVERY_INVALID" });
  expect(fixture.createChallenge).toHaveBeenCalledOnce();
});

it("keeps an unreadable ciphertext out of enrollment and status responses", async () => {
  fixture.row.mockResolvedValue({ credentialsEncrypted: "unreadable", recoveryHashEncrypted: null });
  expect(await status()).toEqual({ status: "unavailable" });
  expect(await (await settings()).json()).toEqual({ configured: false, initialEnrollmentAllowed: false });
});
