import { createHash } from "node:crypto";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import { clinicalRawManifestV3Schema } from "@murphai/clinical-records";
import { assertPathWithinVaultOnDisk, resolveVaultPathOnDisk } from "@murphai/core";
import { parseHostedClinicalRecordsRecordOutcomeRequest, type HostedClinicalRecordsRecordOutcomeRequest } from "@murphai/hosted-execution/clinical-records";
import { resolveRuntimePaths, writeJsonFileAtomic } from "@murphai/runtime-state/node";
import {
  encodeClinicalFhirRetrievalCheckpoint, hashClinicalFhirRetrievalCheckpointIdentity, writeClinicalFhirRetrievalCheckpoint,
  type checkRepeatedClinicalPage, type ClinicalFhirRetrievalCheckpoint as Checkpoint, type ClinicalFhirRetrievalCheckpointIdentity,
} from "@murphai/vault-usecases/clinical-records";

type Repeat = NonNullable<Awaited<ReturnType<typeof checkRepeatedClinicalPage>>>;
export type ClinicalPagePayload = Pick<Checkpoint, "pages" | "attachments" | "documentAttachments">;
type PageBytes = Pick<ClinicalPagePayload, "pages" | "attachments">;
type SavedPage = Partial<PageBytes> & { manifestContent?: string; manifestSha256?: string };
const prefixSchema = "clinical-retrieval-prefix.v1";
export class InvalidClinicalRetrievalPrefix extends Error {}
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/** A failed system read is not damage: rethrow so the wake retries with the companion intact. */
function isTransientReadError(error: unknown) {
  return error instanceof Error && "syscall" in error && "code" in error && error.code !== "ENOENT";
}

function pendingPageDigest(page: Checkpoint["pages"][number]) {
  const descriptor = [page.queryScopeId, page.sliceId, page.resourceType, page.pageUrlHash];
  return createHash("sha256").update(JSON.stringify(descriptor)).update(page.content).digest("hex");
}

async function optionalJson(file: string) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

function resumeRoot(vaultRoot: string) {
  return path.join(resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot, "retrieval-resume");
}

function terminalOutcome(raw: unknown) {
  const result = parseHostedClinicalRecordsRecordOutcomeRequest(raw);
  if (result.status === "preempted") throw new Error("Invalid terminal clinical outcome.");
  return { ...result, status: result.status };
}

/** Web returns only the wake identity once credentials expire. Look up the saved counts on redelivery. */
export async function readCompletedAuthorizationOutcome(vaultRoot: string, wake: Pick<ClinicalFhirRetrievalCheckpointIdentity, "runId" | "generation">) {
  const root = resumeRoot(vaultRoot);
  await assertPathWithinVaultOnDisk(vaultRoot, root);
  let connections;
  try { connections = await readdir(root, { withFileTypes: true }); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  for (const connection of connections) {
    if (!connection.isDirectory() || !/^[a-f0-9]{64}$/.test(connection.name)) continue;
    const file = path.join(root, connection.name, "outcome.json");
    await assertPathWithinVaultOnDisk(vaultRoot, file);
    const saved = await optionalJson(file);
    if (saved?.schema === "clinical-retrieval-outcome.v1" && saved.outcome?.errorCode === "authorization-required"
      && saved.outcome.runId === wake.runId && saved.outcome.generation === wake.generation) return terminalOutcome(saved.outcome);
  }
  return null;
}

/** The v4 anchor belongs to both runner versions. Only this runner advances the companion cursor. */
export class ClinicalRetrievalPrefix {
  private readonly root: string;
  private readonly identityHash: string;
  private anchor?: Checkpoint;
  private anchorHash?: string;
  length = 0;
  publishing = false;
  previous?: Repeat["previous"];

  constructor(private readonly vaultRoot: string, private readonly identity: ClinicalFhirRetrievalCheckpointIdentity) {
    this.root = path.join(resumeRoot(vaultRoot), hash(identity.connectionId));
    this.identityHash = hashClinicalFhirRetrievalCheckpointIdentity(identity);
  }

  private async file(name: string) {
    const target = path.join(this.root, name);
    await assertPathWithinVaultOnDisk(this.vaultRoot, target);
    return target;
  }
  private saveAnchor(checkpoint: Checkpoint) {
    return writeClinicalFhirRetrievalCheckpoint({ checkpoint, identity: this.identity, vaultRoot: this.vaultRoot });
  }

  async completed() {
    const saved = await optionalJson(await this.file("outcome.json"));
    if (saved?.schema !== "clinical-retrieval-outcome.v1" || saved.identity !== this.identityHash) return null;
    const result = terminalOutcome(saved.outcome);
    if (result.runId !== this.identity.runId || result.generation !== this.identity.generation) throw new Error("Clinical outcome identity mismatch.");
    return result;
  }

  async discardOwnedPrefix() {
    const progress = await optionalJson(await this.file("prefix/progress.json")).catch(() => null);
    if (progress?.identity === this.identityHash) await rm(await this.file("prefix"), { recursive: true, force: true });
  }

  async complete(outcome: HostedClinicalRecordsRecordOutcomeRequest) {
    await writeJsonFileAtomic(await this.file("outcome.json"), { schema: "clinical-retrieval-outcome.v1", identity: this.identityHash, outcome }, { mode: 0o600 });
  }

  private anchorDigest(anchor: Checkpoint) {
    // A rollback warning is for the v4 reader only. Every other field, including accepted documents, binds the companion.
    const normalized = { ...anchor, errors: anchor.errors.filter(error => error.code !== "pagination-replayed") };
    return hash(JSON.stringify(encodeClinicalFhirRetrievalCheckpoint(normalized, this.identity)));
  }

  /** A null result requests eager replay from the v4 checkpoint. */
  async restore(anchor: Checkpoint) {
    try {
      const saved = await optionalJson(await this.file("prefix/progress.json"));
      if (!saved || !anchor.pages.length || saved.identity !== this.identityHash
        || saved.schema !== prefixSchema
        || saved.anchor !== this.anchorDigest(anchor)) return anchor;
      // An eager writer can commit the anchor's batch and crash before moving its v4 cursor.
      const slot = await resolveVaultPathOnDisk(this.vaultRoot, this.manifestPath(anchor.batchIndex));
      if (saved.publishing !== true && await stat(slot.absolutePath, { throwIfNoEntry: false })) return null;
      this.anchor = anchor;
      this.anchorHash = saved.anchor;
      this.length = saved.live.batchIndex - anchor.batchIndex;
      if (!Number.isSafeInteger(this.length) || this.length < 1) throw new Error("Invalid clinical prefix length.");
      this.publishing = saved.publishing === true;
      const checkpoint = await this.pendingCheckpoint(saved.live, saved.pendingPageSha256);
      const { schema: _schema, identity: _id, identityHash: _hash, ...live } = encodeClinicalFhirRetrievalCheckpoint(checkpoint, this.identity);
      const { previous } = await this.page(this.length - 1);
      if (hash(previous.manifestContent) !== live.previousBatch?.sha256 || previous.manifestPath !== live.previousBatch.manifestPath) {
        throw new Error("Clinical prefix predecessor mismatch.");
      }
      this.previous = previous;
      return live;
    } catch (error) {
      this.finish();
      if (isTransientReadError(error)) throw error;
      return null;
    }
  }

  private async pendingCheckpoint(live: Checkpoint, pendingPageSha256?: string) {
    if (!pendingPageSha256) {
      if (live.totalBodyBytes && !live.pages.length) throw new Error("Missing clinical pending page.");
      return live;
    }
    const pending = await this.readSlot(this.length);
    if (pending.pages?.length !== 1 || pendingPageDigest(pending.pages[0]!) !== pendingPageSha256) {
      throw new Error("Clinical pending page mismatch.");
    }
    // Before progress commits, the slot can contain bytes whose ticket is still pending.
    const accepted = new Set(live.documentAttachments.flatMap(doc => doc.status === "downloaded" ? [doc.relativePath] : []));
    return { ...live, pages: pending.pages, attachments: pending.attachments?.filter(file => accepted.has(file.relativePath)) };
  }

  private manifestPath(batchIndex: number) {
    return `raw/clinical/fhir/${this.identity.connectionId}/${this.identity.retrievalJobId}-batch-${batchIndex}/manifest.json`;
  }

  private async readSlot(index: number): Promise<SavedPage> {
    return JSON.parse(await readFile(await this.file(`prefix/${index}.json`), "utf8"));
  }

  private async writeSlot(page: SavedPage) {
    await writeJsonFileAtomic(await this.file(`prefix/${this.length}.json`), page, { mode: 0o600 });
  }

  async persist(checkpoint: Checkpoint) {
    if (!this.anchor) {
      await this.saveAnchor(checkpoint);
      await this.cleanup();
      return;
    }
    const { pages, attachments, ...live } = encodeClinicalFhirRetrievalCheckpoint(checkpoint, this.identity);
    if (pages.length) await this.writeSlot({ pages, attachments });
    await writeJsonFileAtomic(await this.file("prefix/progress.json"), { schema: prefixSchema, identity: this.identityHash,
      anchor: this.anchorHash, publishing: this.publishing, live: { ...live, pages: [], attachments: [] },
      ...(pages.length ? { pendingPageSha256: pendingPageDigest(pages[0]!) } : {}) }, { mode: 0o600 });
  }

  async append(checkpoint: Checkpoint, repeated: Repeat) {
    if (!this.anchor) {
      this.anchor = structuredClone(checkpoint);
      this.anchorHash = this.anchorDigest(checkpoint);
    }
    // Page zero already lives in v4. Later pages keep their bytes at the same ordinal as they move from pending to verified.
    await this.writeSlot({ ...(this.length ? { pages: checkpoint.pages, attachments: checkpoint.attachments } : {}),
      manifestContent: repeated.previous.manifestContent, manifestSha256: repeated.manifestSha256 });
    this.length++;
    this.previous = repeated.previous;
    if (this.length === 2 && !this.anchor.errors.length) {
      // Only an older reader that has lost the live cursor needs this uncertainty.
      await this.saveAnchor({ ...this.anchor, errors: [{ code: "pagination-replayed", message: "Continuation pages may differ on replay." }] });
    }
  }

  async page(index: number) {
    try {
      const saved = await this.readSlot(index);
      const manifestContent = saved.manifestContent;
      if (!manifestContent || hash(manifestContent) !== saved.manifestSha256) throw new Error("Invalid clinical prefix manifest.");
      const manifest = clinicalRawManifestV3Schema.parse(JSON.parse(manifestContent));
      const file = manifest.resourceFiles[0]!;
      const bytes = index === 0 ? this.anchor! : saved;
      const content = bytes.pages?.[0]?.content;
      const batchIndex = this.anchor!.batchIndex + index;
      if (content === undefined || !bytes.attachments || manifest.connectionId !== this.identity.connectionId || manifest.batch?.runId !== this.identity.retrievalJobId
        || manifest.batch.index !== batchIndex || file.sha256 !== hash(content)) throw new Error("Clinical prefix page mismatch.");
      const { queryScopeId, sliceId, resourceType, pageUrlHash } = file;
      const payload: ClinicalPagePayload = { pages: [{ content, queryScopeId, sliceId, resourceType, pageUrlHash }],
        attachments: bytes.attachments, documentAttachments: manifest.documentAttachments ?? [] };
      encodeClinicalFhirRetrievalCheckpoint({ ...this.anchor, ...payload, totalBodyBytes: Buffer.byteLength(content) }, this.identity);
      const previous = { manifestContent, manifestPath: this.manifestPath(batchIndex), page: { content, relativePath: file.relativePath } };
      return { previous, payload };
    } catch (cause) {
      if (isTransientReadError(cause)) throw cause;
      throw new InvalidClinicalRetrievalPrefix("Unusable staged clinical page.", { cause });
    }
  }

  async beginPublication(checkpoint: Checkpoint) {
    this.publishing = true;
    await this.persist(checkpoint);
    checkpoint.importedCounts = { ...this.anchor!.importedCounts };
    this.restoreTip(checkpoint);
  }

  private restoreTip(checkpoint: Checkpoint) {
    if (!this.anchor) return;
    checkpoint.batchIndex = this.anchor.batchIndex;
    checkpoint.previousBatch = this.anchor.previousBatch;
  }

  finish(checkpoint?: Checkpoint) {
    if (checkpoint) this.restoreTip(checkpoint);
    this.anchor = undefined;
    this.anchorHash = undefined;
    this.previous = undefined;
    this.length = 0;
    this.publishing = false;
  }

  async cleanup() {
    await rm(await this.file("prefix"), { recursive: true, force: true });
  }
}
