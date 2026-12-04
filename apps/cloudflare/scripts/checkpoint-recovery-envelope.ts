import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  decapsulate, diffieHellman, encapsulate, generateKeyPairSync, hkdfSync, randomBytes,
} from "node:crypto";
import {
  buildHostedStorageAad, decryptHostedStoragePayload, deriveHostedStorageKey,
  parseHostedCipherEnvelope, parseHostedRecipientPrivateJwk, parseHostedRecipientPublicJwk,
} from "@murphai/runtime-state";
import { hostedArtifactObjectKey } from "@murphai/hosted-execution/storage-paths";

const REQUEST_CONTEXT = Buffer.from("murph.checkpoint-recovery-assessment.v1");
const INSPECTION_SCHEMA = "murph.checkpoint-mailbox-inspection.v1";
function isRequestSchema(value: unknown): boolean { return value === REQUEST_CONTEXT.toString() || value === INSPECTION_SCHEMA; }
export interface RecoveryAssessmentRequest {
  schema: "murph.checkpoint-recovery-assessment.v1" | "murph.checkpoint-mailbox-inspection.v1";
  userId: string;
  expectedWorkspaceVersion: string;
  before: string;
  expiresAt: string;
  partialRecovery?: { timezone: string; completedOnboarding: boolean };
  mailboxInspection?: { snapshotFingerprint: string; items: { mailboxItemId: string; laneSeq: string; inputId: string | null }[] };
}

export function recoveryPublicJwk(privateJwkJson: string): JsonWebKey {
  return createPublicKey(recoveryPrivateKey(privateJwkJson)).export({ format: "jwk" });
}

function recoveryPrivateKey(json: string) {
  return createPrivateKey({ key: parseHostedRecipientPrivateJwk(JSON.parse(json)), format: "jwk" });
}

function recoveryCipherKey(shared: Buffer) {
  try {
    return Buffer.from(hkdfSync("sha256", shared, REQUEST_CONTEXT, REQUEST_CONTEXT, 32));
  } finally { shared.fill(0); }
}

function sealRecoveryKey(jwk: JsonWebKey) {
  const recipient = parseHostedRecipientPublicJwk(jwk);
  const publicKey = createPublicKey({ key: recipient, format: "jwk" });
  if (recipient.kty === "AKP") {
    const { sharedKey, ciphertext } = encapsulate(publicKey);
    return { key: recoveryCipherKey(sharedKey), header: { kemCiphertext: ciphertext.toString("base64url") } };
  }
  const ephemeral = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    key: recoveryCipherKey(diffieHellman({ privateKey: ephemeral.privateKey, publicKey })),
    header: { ephemeral: ephemeral.publicKey.export({ format: "jwk" }) },
  };
}

function openRecoveryKey(envelope: { ephemeral?: unknown; kemCiphertext?: unknown }, privateJwkJson: string) {
  const privateKey = recoveryPrivateKey(privateJwkJson);
  if (privateKey.asymmetricKeyType === "ml-kem-768") {
    const kem = envelope.kemCiphertext;
    if (envelope.ephemeral !== undefined || typeof kem !== "string") {
      throw new Error("invalid_recovery_request");
    }
    const ciphertext = Buffer.from(kem, "base64url");
    if (ciphertext.length !== 1088 || ciphertext.toString("base64url") !== kem) {
      throw new Error("invalid_recovery_request");
    }
    return recoveryCipherKey(decapsulate(privateKey, ciphertext));
  }
  if (envelope.kemCiphertext !== undefined || !envelope.ephemeral) throw new Error("invalid_recovery_request");
  const peer = parseHostedRecipientPublicJwk(envelope.ephemeral);
  if (peer.kty !== "EC") throw new Error("invalid_recovery_request");
  return recoveryCipherKey(diffieHellman({ privateKey, publicKey: createPublicKey({ key: peer, format: "jwk" }) }));
}

// The caller needs only this public key. Member selectors never appear in
// workflow inputs, logs, files, or command-line arguments in plaintext.
export function sealRecoveryAssessmentRequest(request: RecoveryAssessmentRequest, publicJwk: JsonWebKey): string {
  const iv = randomBytes(12);
  const { key, header } = sealRecoveryKey(publicJwk);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    cipher.setAAD(REQUEST_CONTEXT);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(request)), cipher.final(), cipher.getAuthTag()]);
    return Buffer.from(JSON.stringify({
      schema: request.schema, ...header,
      iv: iv.toString("base64url"), ciphertext: ciphertext.toString("base64url"),
    })).toString("base64url");
  } finally { key.fill(0); }
}

export function openRecoveryAssessmentRequest(sealed: string, privateJwkJson: string, now = Date.now()): RecoveryAssessmentRequest {
  if (!/^[A-Za-z0-9_-]{1,10240}$/.test(sealed)) throw new Error("invalid_recovery_request");
  const envelope = JSON.parse(Buffer.from(sealed, "base64url").toString("utf8"));
  if (!isRequestSchema(envelope.schema)) throw new Error("invalid_recovery_request");
  const iv = Buffer.from(envelope.iv, "base64url");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64url");
  if (iv.length !== 12 || ciphertext.length < 16) throw new Error("invalid_recovery_request");
  const key = openRecoveryKey(envelope, privateJwkJson);
  let plaintext: Buffer | undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAAD(REQUEST_CONTEXT);
    decipher.setAuthTag(ciphertext.subarray(-16));
    plaintext = decipher.update(ciphertext.subarray(0, -16));
    decipher.final();
    const request = validateRequest(JSON.parse(plaintext.toString("utf8")), now);
    if (request.schema !== envelope.schema) throw new Error("invalid_recovery_request");
    return request;
  } finally { key.fill(0); plaintext?.fill(0); }
}

function validateRequest(request: RecoveryAssessmentRequest, now: number): RecoveryAssessmentRequest {
    if (!isRequestSchema(request.schema) || typeof request.userId !== "string"
      || request.userId.length < 1 || request.userId.length > 256
      || typeof request.expectedWorkspaceVersion !== "string" || !/^[0-9]{1,20}$/.test(request.expectedWorkspaceVersion)
      || typeof request.before !== "string" || !Number.isFinite(Date.parse(request.before)) || Date.parse(request.before) > now
      || typeof request.expiresAt !== "string" || !Number.isFinite(Date.parse(request.expiresAt))
      || Date.parse(request.expiresAt) <= now || Date.parse(request.expiresAt) > now + 60 * 60_000) {
      throw new Error("invalid_recovery_request");
    }
    validatePartialRecoveryInstruction(request.partialRecovery);
    validateMailboxInspection(request);
    return request;
}

function validatePartialRecoveryInstruction(partial: RecoveryAssessmentRequest["partialRecovery"]): void {
    if (partial !== undefined) {
      if (!partial || typeof partial !== "object" || typeof partial.timezone !== "string" || partial.timezone.length > 100
        || typeof partial.completedOnboarding !== "boolean"
        || Object.keys(partial).some(key => key !== "timezone" && key !== "completedOnboarding")) throw new Error("invalid_recovery_request");
      try { new Intl.DateTimeFormat("en", { timeZone: partial.timezone }).format(); }
      catch { throw new Error("invalid_recovery_request"); }
    }
}

// Artifact object names hide the content hash needed for their AAD. Derive a
// candidate hash from GCM's provisional bytes, discard those bytes, then use
// the canonical authenticated decryptor. Nothing parses, returns, persists,
// or reports provisional plaintext. A valid tag AND exact member-scoped object
// name are required before any recovered content can leave this function.
export async function authenticateUnindexedArtifact(input: {
  serialized: Uint8Array; objectKey: string; rootKey: Uint8Array; userId: string;
}): Promise<{ sha256: string; plaintext: Uint8Array }> {
  const envelope = parseHostedCipherEnvelope(JSON.parse(new TextDecoder().decode(input.serialized)));
  if (envelope.scope !== "artifact") throw new Error("invalid_artifact_scope");
  const key = await deriveHostedStorageKey(input.rootKey, "artifact");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const iv = Buffer.from(envelope.iv, "base64");
  if (iv.length !== 12 || ciphertext.length < 16) { key.fill(0); throw new Error("invalid_artifact_envelope"); }
  let candidate: Buffer | undefined;
  let sha256: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    candidate = decipher.update(ciphertext.subarray(0, -16));
    sha256 = createHash("sha256").update(candidate).digest("hex");
  } finally { key.fill(0); candidate?.fill(0); }
  if (await hostedArtifactObjectKey({ sha256, userId: input.userId }) !== input.objectKey) {
    throw new Error("artifact_ownership_or_hash_mismatch");
  }
  const plaintext = await decryptHostedStoragePayload({
    envelope, key: input.rootKey, expectedKeyId: envelope.keyId, scope: "artifact",
    aad: buildHostedStorageAad({ key: input.objectKey, purpose: "artifact", sha256, userId: input.userId }),
  });
  return { sha256, plaintext };
}

function validateMailboxInspection(request: RecoveryAssessmentRequest): void {
  const inspection = request.mailboxInspection;
  if (inspection === undefined) {
    if (request.schema === INSPECTION_SCHEMA) throw new Error("invalid_recovery_request");
    return;
  }
  if (request.schema !== INSPECTION_SCHEMA || request.partialRecovery || !inspection || typeof inspection !== "object"
    || Object.keys(inspection).some(key => !["snapshotFingerprint", "items"].includes(key))
    || !/^[a-f0-9]{64}$/.test(inspection.snapshotFingerprint)
    || !Array.isArray(inspection.items) || inspection.items.length < 1 || inspection.items.length > 12) {
    throw new Error("invalid_recovery_request");
  }
  const ids = new Set<string>();
  const seqs = new Set<string>();
  const inputs = new Set<string>();
  for (const item of inspection.items) {
    validateInspectionItem(item);
    if (ids.has(item.mailboxItemId) || seqs.has(item.laneSeq) || item.inputId !== null && inputs.has(item.inputId)) {
      throw new Error("invalid_recovery_request");
    }
    ids.add(item.mailboxItemId); seqs.add(item.laneSeq);
    if (item.inputId !== null) inputs.add(item.inputId);
  }
}

function validateInspectionItem(item: NonNullable<RecoveryAssessmentRequest["mailboxInspection"]>["items"][number]): void {
  if (!item || typeof item !== "object" || Object.keys(item).some(key => !["mailboxItemId", "laneSeq", "inputId"].includes(key))
    || typeof item.mailboxItemId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,191}$/.test(item.mailboxItemId)
    || typeof item.laneSeq !== "string" || !/^[1-9][0-9]{0,19}$/.test(item.laneSeq)
    || item.inputId !== null && (typeof item.inputId !== "string" || !/^ain_[a-f0-9]{32}$/.test(item.inputId))) {
    throw new Error("invalid_recovery_request");
  }
}
