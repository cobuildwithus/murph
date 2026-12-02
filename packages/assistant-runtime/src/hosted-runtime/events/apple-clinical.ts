import { createHash } from "node:crypto";
import type { HostedExecutionAppleClinicalWake } from "@murphai/hosted-execution/contracts";
import type { AppleClinicalAck } from "@murphai/hosted-execution/clinical-records";
import { ClinicalFhirSnapshotRejectedError, importAppleHealthClinicalBatch } from "@murphai/vault-usecases/clinical-records";
import type { HostedRuntimeClinicalRecordsPort } from "../platform.ts";
import { createNoopMailboxEffect } from "./mailbox-outcome.ts";

export async function importAppleClinicalWake(wake: HostedExecutionAppleClinicalWake, port: HostedRuntimeClinicalRecordsPort | null | undefined,
  vaultRoot: string, signal?: AbortSignal | null) {
  if (!port?.readAppleBatch || !port.ackAppleBatch) throw new Error("Clinical batch processing unavailable.");
  const { batchId, enrollmentId, eventId } = wake;
  const pointer = { batchId, enrollmentId, eventId };
  const stage = await port.readAppleBatch({ ...pointer, includeBody: true }, { signal });
  const effect = { conversationMetrics: null, mailboxLane: "clinical-records" } as const;
  if (stage.state === "gone") return createNoopMailboxEffect(effect);
  if (stage.state !== "staged") throw new Error("Clinical batch bytes unavailable.");
  const bytes = Buffer.from(stage.body, "base64");
  if (createHash("sha256").update(bytes).digest("hex") !== stage.sha256) throw new Error("Clinical batch integrity check failed.");
  let outcome: AppleClinicalAck["outcome"];
  const assertCurrent = async (generation: string) => {
    signal?.throwIfAborted();
    if (generation !== enrollmentId || (await port.readAppleBatch!({ ...pointer, includeBody: false }, { signal })).state !== "current") {
      throw new Error("Clinical batch authority changed.");
    }
  };
  try {
    const { skipped, snapshot, r4 } = await importAppleHealthClinicalBatch({
      body: bytes, acceptedAt: stage.acceptedAt, expectedBatchId: batchId, signal: signal ?? undefined, assertCurrent, vaultRoot,
    });
    const changes = { created: 0, superseded: 0, retracted: 0 };
    for (const change of snapshot?.receipt.changes ?? []) {
      if (change.action === "created") changes.created++;
      else if (change.action === "superseded") changes.superseded++;
      else if (change.action === "retracted") changes.retracted++;
    }
    outcome = { status: "complete", ...skipped, ...changes, r4, reviewed: snapshot?.reviewDecisionCount ?? 0 };
  } catch (error) {
    if (!(error instanceof ClinicalFhirSnapshotRejectedError)) throw error;
    outcome = { status: "failed", code: "CLINICAL_IMPORT_CONFLICT" };
  }
  await assertCurrent(enrollmentId);
  return createNoopMailboxEffect({ ...effect, systemProgressed: true,
    postCheckpointRecord: { kind: "clinical-records.apple-ack", request: { ...pointer, outcome } } });
}
