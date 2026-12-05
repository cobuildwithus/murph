import { createHash } from "node:crypto";
import { readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";

import { clinicalRawManifestV3Schema } from "@murphai/clinical-records";
import { assertPathWithinVaultOnDisk } from "@murphai/core";
import { parseHostedClinicalRecordsRecordOutcomeRequest, type HostedClinicalRecordsRecordOutcomeRequest } from "@murphai/hosted-execution/clinical-records";
import { resolveRuntimePaths, writeJsonFileAtomic } from "@murphai/runtime-state/node";
import {
  encodeClinicalFhirRetrievalCheckpoint, hashClinicalFhirRetrievalCheckpointIdentity, writeClinicalFhirRetrievalCheckpoint,
  type checkRepeatedClinicalPage, type ClinicalFhirRetrievalCheckpoint as Checkpoint, type ClinicalFhirRetrievalCheckpointIdentity,
} from "@murphai/vault-usecases/clinical-records";

type Repeat = NonNullable<Awaited<ReturnType<typeof checkRepeatedClinicalPage>>>;
export type ClinicalPagePayload = Pick<Checkpoint, "pages" | "attachments" | "documentAttachments">;
type SavedPage = { previous: Repeat["previous"]; attachments: Checkpoint["attachments"] };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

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
  private dirty = false;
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
    const progress = await optionalJson(await this.file("prefix/progress.json"));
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

  async restore(anchor: Checkpoint) {
    this.dirty = true;
    const saved = await optionalJson(await this.file("prefix/progress.json"));
    if (!saved) return anchor;
    // An eager runner can advance (or clear) the portable anchor during rollback.
    if (saved.schema !== "clinical-retrieval-prefix.v1" || saved.identity !== this.identityHash
      || !anchor.pages.length || saved.anchor !== this.anchorDigest(anchor)) return anchor;
    const { schema: _schema, identity: _id, identityHash: _hash, ...live } = encodeClinicalFhirRetrievalCheckpoint(saved.live, this.identity);
    this.length = live.batchIndex - anchor.batchIndex;
    if (this.length < 1) throw new Error("Invalid clinical prefix length.");
    this.anchor = anchor;
    this.anchorHash = saved.anchor;
    this.publishing = saved.publishing === true;
    const { previous } = await this.page(this.length - 1);
    if (hash(previous.manifestContent) !== live.previousBatch?.sha256 || previous.manifestPath !== live.previousBatch.manifestPath) {
      throw new Error("Clinical prefix predecessor mismatch.");
    }
    this.previous = previous;
    return live;
  }

  async persist(checkpoint: Checkpoint) {
    if (!this.anchor) {
      await this.saveAnchor(checkpoint);
      await this.cleanup();
      return;
    }
    const live = encodeClinicalFhirRetrievalCheckpoint(checkpoint, this.identity);
    await writeJsonFileAtomic(await this.file("prefix/progress.json"), { schema: "clinical-retrieval-prefix.v1", identity: this.identityHash,
      anchor: this.anchorHash, publishing: this.publishing, live }, { mode: 0o600 });
  }

  async append(checkpoint: Checkpoint, repeated: Repeat) {
    if (!this.anchor) {
      this.anchor = structuredClone(checkpoint);
      this.anchorHash = this.anchorDigest(checkpoint);
    }
    this.dirty = true;
    await writeJsonFileAtomic(await this.file(`prefix/${this.length}.json`), {
      previous: repeated.previous, attachments: checkpoint.attachments,
    } satisfies SavedPage, { mode: 0o600 });
    this.length++;
    this.previous = repeated.previous;
    if (this.length === 2 && !this.anchor.errors.length) {
      // Only an older reader that has lost the live cursor needs this uncertainty.
      await this.saveAnchor({ ...this.anchor, errors: [{ code: "pagination-replayed", message: "Continuation pages may differ on replay." }] });
    }
  }

  async page(index: number) {
    const { previous, attachments }: SavedPage = JSON.parse(await readFile(await this.file(`prefix/${index}.json`), "utf8"));
    const manifest = clinicalRawManifestV3Schema.parse(JSON.parse(previous.manifestContent));
    const file = manifest.resourceFiles[0]!;
    const content = previous.page.content;
    if (manifest.connectionId !== this.identity.connectionId || manifest.batch?.runId !== this.identity.retrievalJobId
      || manifest.batch.index !== this.anchor!.batchIndex + index || file.sha256 !== hash(content) || file.relativePath !== previous.page.relativePath) {
      throw new Error("Clinical prefix page does not match its accepted batch.");
    }
    const { queryScopeId, sliceId, resourceType, pageUrlHash } = file;
    const payload: ClinicalPagePayload = { pages: [{ content, queryScopeId, sliceId, resourceType, pageUrlHash }],
      attachments, documentAttachments: manifest.documentAttachments ?? [] };
    return { previous, payload };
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
    if (this.dirty) await rm(await this.file("prefix"), { recursive: true, force: true });
    this.dirty = false;
  }
}
