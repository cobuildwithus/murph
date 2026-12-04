import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  decapsulate, encapsulate, hkdfSync, randomBytes, type KeyObject,
} from "node:crypto";
import {
  buildHostedStorageAad, decryptHostedStoragePayload, deriveHostedStorageKey,
  parseHostedCipherEnvelope,
} from "@murphai/runtime-state";
import { hostedArtifactObjectKey } from "@murphai/hosted-execution/storage-paths";

const ASSESSMENT_SCHEMA = "murph.checkpoint-recovery-assessment.v1";
const INSPECTION_SCHEMA = "murph.checkpoint-mailbox-inspection.v1";
// The tuple index is the v2 wire schema byte.
const REQUEST_SCHEMAS = [ASSESSMENT_SCHEMA, INSPECTION_SCHEMA] as const;
const V2_PREFIX = "v2.";
const SUITE = "ml-kem-768-hkdf-sha256-aes-256-gcm";
const V2_DOMAIN = Buffer.from(`murph.checkpoint-recovery-envelope.v2/${SUITE}`);
const HOUR_MS = 60 * 60_000;

// After "v2.", encode once: schema byte | SHA-256(SPKI) | KEM ciphertext |
// 12-byte IV | AES-GCM ciphertext | 16-byte tag. Offsets are in decoded bytes.
const KEY_ID_END = 1 + 32;
const HEADER_BYTES = KEY_ID_END + 1088;
const PAYLOAD_START = HEADER_BYTES + 12;
const TAG_BYTES = 16;
// Includes the prefix. Allows 12 maximum-width selectors, ISO timestamps and
// even six JSON escape bytes for each of the 256 UTF-16 code units in userId.
export const MAX_RECOVERY_ENVELOPE_CHARS = 10_240;

export interface RecoveryAssessmentRequest {
  schema: typeof REQUEST_SCHEMAS[number];
  userId: string;
  expectedWorkspaceVersion: string;
  before: string;
  expiresAt: string;
  partialRecovery?: { timezone: string; completedOnboarding: boolean };
  mailboxInspection?: { snapshotFingerprint: string; items: { mailboxItemId: string; laneSeq: string; inputId: string | null }[] };
}

type RecoverySchema = RecoveryAssessmentRequest["schema"];

function isRequestSchema(value: unknown): value is RecoverySchema {
  return value === ASSESSMENT_SCHEMA || value === INSPECTION_SCHEMA;
}

function invalidRequest(): never {
  throw new Error("invalid_recovery_request");
}

function checkSize(chars: number): void {
  if (chars > MAX_RECOVERY_ENVELOPE_CHARS) invalidRequest();
}

function decodeBase64url(encoded: string): Buffer {
  const bytes = Buffer.from(encoded, "base64url");
  if (!bytes.length || bytes.toString("base64url") !== encoded) invalidRequest();
  return bytes;
}

function recoveryPrivateKey(pem: string): KeyObject {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ml-kem-768") throw new Error("invalid_recovery_key");
  return key;
}

function publicSpki(key: KeyObject): Buffer {
  return key.export({ format: "der", type: "spki" });
}

function recipientId(spki: Buffer): Buffer {
  return createHash("sha256").update(spki).digest();
}

export function recoveryPublicKey(privateKeyPem: string) {
  const spki = publicSpki(createPublicKey(recoveryPrivateKey(privateKeyPem)));
  return {
    schema: "murph.recovery-public-key.v2",
    suite: SUITE,
    recipientKeyId: recipientId(spki).toString("base64url"),
    publicKeySpki: spki.toString("base64url"),
  } as const;
}

function v2Context(schema: RecoverySchema, header: Buffer) {
  // HKDF info in Node is limited to 1024 bytes. Commit to the entire
  // domain-separated transcript with SHA-256 and authenticate it verbatim as AAD.
  const aad = Buffer.concat([V2_DOMAIN, Buffer.from(`\0${schema}\0`), header]);
  return { aad, info: createHash("sha256").update(aad).digest(), salt: V2_DOMAIN };
}

export function sealRecoveryAssessmentRequest(
  request: RecoveryAssessmentRequest, recipient: ReturnType<typeof recoveryPublicKey>,
): string {
  if (!isRequestSchema(request.schema)) invalidRequest();
  const serialized = JSON.stringify(request);
  const frameBytes = PAYLOAD_START + Buffer.byteLength(serialized) + TAG_BYTES;
  checkSize(V2_PREFIX.length + Math.ceil(frameBytes * 4 / 3));

  const spki = decodeBase64url(recipient.publicKeySpki);
  const publicKey = createPublicKey({ key: spki, type: "spki", format: "der" });
  const id = recipientId(spki);
  if (recipient.schema !== "murph.recovery-public-key.v2" || recipient.suite !== SUITE
    || publicKey.asymmetricKeyType !== "ml-kem-768" || !publicSpki(publicKey).equals(spki)
    || recipient.recipientKeyId !== id.toString("base64url")) {
    throw new Error("invalid_recovery_key");
  }
  const { ciphertext: kemCiphertext, sharedKey } = encapsulate(publicKey);
  let key: Buffer | undefined;
  try {
    const header = Buffer.concat([Buffer.from([REQUEST_SCHEMAS.indexOf(request.schema)]), id, kemCiphertext]);
    const { aad, salt, info } = v2Context(request.schema, header);
    key = Buffer.from(hkdfSync("sha256", sharedKey, salt, info, 32));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad);
    const frame = Buffer.concat([header, iv, cipher.update(serialized, "utf8"), cipher.final(), cipher.getAuthTag()]);
    return V2_PREFIX + frame.toString("base64url");
  } finally {
    sharedKey.fill(0);
    key?.fill(0);
  }
}

export function openRecoveryAssessmentRequest(
  sealed: string, privateKeyPem: string | undefined, now = Date.now(),
): RecoveryAssessmentRequest {
  let sharedKey: Buffer | undefined;
  let key: Buffer | undefined;
  let plaintext: Buffer | undefined;
  try {
    checkSize(sealed.length);
    if (!sealed.startsWith(V2_PREFIX)) invalidRequest();
    const frame = decodeBase64url(sealed.slice(V2_PREFIX.length));
    if (frame.length <= PAYLOAD_START + TAG_BYTES) invalidRequest();
    const schema = REQUEST_SCHEMAS[frame.readUInt8(0)];
    if (!schema) invalidRequest();
    const privateKey = recoveryPrivateKey(privateKeyPem ?? "");
    const spki = publicSpki(createPublicKey(privateKey));
    if (!recipientId(spki).equals(frame.subarray(1, KEY_ID_END))) invalidRequest();

    const { aad, salt, info } = v2Context(schema, frame.subarray(0, HEADER_BYTES));
    const iv = frame.subarray(HEADER_BYTES, PAYLOAD_START);
    const ciphertext = frame.subarray(PAYLOAD_START);
    sharedKey = decapsulate(privateKey, frame.subarray(KEY_ID_END, HEADER_BYTES));
    key = Buffer.from(hkdfSync("sha256", sharedKey, salt, info, 32));
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(ciphertext.subarray(-TAG_BYTES));
    plaintext = decipher.update(ciphertext.subarray(0, -TAG_BYTES));
    decipher.final();
    const request = validateRequest(JSON.parse(plaintext.toString("utf8")), now);
    if (request.schema !== schema) invalidRequest();
    return request;
  } catch {
    // Crypto, key import and JSON errors may contain private input.
    return invalidRequest();
  } finally {
    sharedKey?.fill(0);
    key?.fill(0);
    plaintext?.fill(0);
  }
}

function validateRequest(request: RecoveryAssessmentRequest, now: number): RecoveryAssessmentRequest {
    if (!isRequestSchema(request.schema) || typeof request.userId !== "string"
      || request.userId.length < 1 || request.userId.length > 256
      || typeof request.expectedWorkspaceVersion !== "string" || !/^[0-9]{1,20}$/.test(request.expectedWorkspaceVersion)
      || typeof request.before !== "string" || !Number.isFinite(Date.parse(request.before)) || Date.parse(request.before) > now
      || typeof request.expiresAt !== "string" || !Number.isFinite(Date.parse(request.expiresAt))
      || Date.parse(request.expiresAt) <= now || Date.parse(request.expiresAt) > now + HOUR_MS) {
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
