import { CLINICAL_RECEIPT_PROTOCOL, isOracleLifetimeSearch, type ClinicalRetrievalProtocol } from "@murphai/clinical-records/retrieval-limits";
import { hasClinicalRunChanges } from "@murphai/core";
import { createHash } from "node:crypto";
import type {
  HostedExecutionClinicalRecordsSyncRequestedWake,
} from "@murphai/hosted-execution/contracts";
import {
  CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE,
  CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES,
  clinicalFhirRetrievalSliceSchema,
  clinicalSourceSystemSchema,
  countClinicalFhirPageResources,
  clinicalFhirPageHasIncompleteSearchOutcome,
} from "@murphai/clinical-records";
import {
  HOSTED_CLINICAL_RECORDS_AUTHORIZATION_REQUIRED_ERROR_CODE,
  parseHostedClinicalRecordsFetchPageResponse,
  parseHostedClinicalRecordsReadRunResponse,
  type HostedClinicalRecordsOutcomeCounts,
  type HostedClinicalRecordsRecordOutcomeRequest,
  type HostedClinicalRecordsRunDescriptor,
  type HostedClinicalRecordsRetrievalSlice,
} from "@murphai/hosted-execution/clinical-records";
import type {
  ClinicalFhirRetrievalCheckpoint,
  ClinicalFhirRetrievalCheckpointIdentity,
  ClinicalFhirRetrievalCheckpointRecord,
  ClinicalFhirSnapshotImportInput,
  ClinicalFhirSnapshotImportResult,
} from "@murphai/vault-usecases/clinical-records";

import type {
  HostedRuntimeClinicalRecordsPort,
} from "./platform.ts";
import {
  createHostedBackgroundMaintenanceCancellation,
} from "./background-maintenance-cancellation.ts";

import { ClinicalRetrievalPrefix } from "./clinical-retrieval-prefix.ts";
import { fetchPendingClinicalDocuments, stageClinicalPageDocuments } from "./clinical-records-maintenance-documents.ts";
import { admitHostedClinicalEnrichmentWake } from "./clinical-enrichment-wake.ts";

const CLINICAL_RECORDS_VAULT_MODULE_SPECIFIER =
  "@murphai/vault-usecases/clinical-records";

type ClinicalFhirRetrievalWork = HostedClinicalRecordsRetrievalSlice;

function clinicalPageFetchOptions(signal: AbortSignal | null, sourceSystem: string, scope: ClinicalFhirRetrievalWork) {
  return isOracleLifetimeSearch(sourceSystem, scope) ? { signal, oracleLifetimeSearch: true } : { signal };
}

type ClinicalRecordsVaultModule = {
  clearClinicalFhirRetrievalCheckpoint(input: {
    identity: Pick<ClinicalFhirRetrievalCheckpointIdentity, "generation" | "runId">;
    vaultRoot: string;
  }): Promise<void>;
  checkRepeatedClinicalPage: typeof import("@murphai/vault-usecases/clinical-records").checkRepeatedClinicalPage;
  importClinicalFhirSnapshot(
    input: ClinicalFhirSnapshotImportInput, pageIndex?: number,
  ): Promise<Omit<ClinicalFhirSnapshotImportResult, "receipt">>;
  readClinicalFhirRetrievalCheckpoint(input: {
    identity: ClinicalFhirRetrievalCheckpointIdentity;
    vaultRoot: string;
  }): Promise<ClinicalFhirRetrievalCheckpoint | null>;
  readClinicalFhirRetrievalCheckpointForRun(input: {
    identity: Pick<ClinicalFhirRetrievalCheckpointIdentity, "generation" | "runId">;
    vaultRoot: string;
  }): Promise<ClinicalFhirRetrievalCheckpointRecord | null>;
  writeClinicalFhirRetrievalCheckpoint(input: {
    checkpoint: ClinicalFhirRetrievalCheckpoint;
    identity: ClinicalFhirRetrievalCheckpointIdentity;
    vaultRoot: string;
  }): Promise<void>;
};

export interface HostedClinicalRecordsSyncMetrics {
  counts: HostedClinicalRecordsOutcomeCounts;
  outcome: HostedClinicalRecordsRecordOutcomeRequest | null;
  status: "completed" | "failed" | "partial" | "unavailable" | "yielded";
}

export async function runHostedClinicalRecordsSyncWakeLane(input: {
  clinicalRecordsPort?: HostedRuntimeClinicalRecordsPort | null;
  importSnapshot?: ClinicalRecordsVaultModule["importClinicalFhirSnapshot"];
  signal?: AbortSignal | null;
  shouldYieldClinicalRecords?: (() => boolean) | null;
  vaultRoot: string;
  wake: HostedExecutionClinicalRecordsSyncRequestedWake;
}): Promise<HostedClinicalRecordsSyncMetrics> {
  const cancellation = createHostedBackgroundMaintenanceCancellation({
    signal: input.signal ?? null,
    shouldYield: input.shouldYieldClinicalRecords ?? null,
    timeoutMs: null,
  });
  try {
    return await runHostedClinicalRecordsSyncWakeLaneWithCancellation({
      ...input,
      signal: cancellation.signal,
    });
  } catch (error) {
    // Every page's cursor is saved before the next read, so a yield or a
    // workspace pause resumes where it stopped and is not a failed attempt.
    if (cancellation.readReason() !== null || isClinicalRecordsPreemption(error)) {
      return { counts: emptyCounts(), outcome: null, status: "yielded" };
    }
    throw error;
  } finally {
    cancellation.dispose();
  }
}

async function runHostedClinicalRecordsSyncWakeLaneWithCancellation(input: {
  clinicalRecordsPort?: HostedRuntimeClinicalRecordsPort | null;
  importSnapshot?: ClinicalRecordsVaultModule["importClinicalFhirSnapshot"];
  signal: AbortSignal | null;
  shouldYieldClinicalRecords?: (() => boolean) | null;
  vaultRoot: string;
  wake: HostedExecutionClinicalRecordsSyncRequestedWake;
}): Promise<HostedClinicalRecordsSyncMetrics> {
  const port = input.clinicalRecordsPort;
  if (!port) {
    throw new HostedClinicalRecordsRuntimeError(
      "CLINICAL_RECORDS_PORT_NOT_CONFIGURED",
      "Hosted clinical records sync requires a configured runtime port.",
    );
  }

  throwIfPreempted(input);
  const readResponsePayload = await port.readRun(
    {
      generation: input.wake.generation,
      runId: input.wake.runId,
    },
    { signal: input.signal },
  );
  throwIfPreempted(input);
  const readResponse = parseHostedClinicalRecordsReadRunResponse(readResponsePayload);
  if (readResponse.status === "unavailable" && readResponse.retryable) {
    throw new HostedClinicalRecordsRuntimeError(
      "CLINICAL_RECORDS_RUN_RETRYABLE",
      "Hosted clinical records run is temporarily unavailable.",
    );
  }
  const vaultModule = await loadClinicalRecordsVaultModule();
  let checkpoint: ClinicalFhirRetrievalCheckpoint;
  let checkpointIdentity: ClinicalFhirRetrievalCheckpointIdentity;
  let recoveringAuthorizationRequired = false;
  if (readResponse.status === "unavailable") {
    if (readResponse.errorCode !== HOSTED_CLINICAL_RECORDS_AUTHORIZATION_REQUIRED_ERROR_CODE) {
      await vaultModule.clearClinicalFhirRetrievalCheckpoint({
        identity: input.wake,
        vaultRoot: input.vaultRoot,
      });
      return unavailableClinicalRecordsSync();
    }
    const record = await vaultModule.readClinicalFhirRetrievalCheckpointForRun({
      identity: input.wake,
      vaultRoot: input.vaultRoot,
    });
    if (!record) {
      return unavailableClinicalRecordsSync();
    }
    checkpoint = record.checkpoint;
    checkpointIdentity = record.identity;
    recoveringAuthorizationRequired = true;
  } else {
    const run = readResponse.run;
    assertRunMatchesWake(run, input.wake);
    throwIfPreempted(input);
    checkpointIdentity = {
      evidenceRepresentation: run.evidenceRepresentation,
      connectionId: run.connectionId,
      fetchedAt: run.fetchedAt,
      fhirBaseUrlHash: run.fhirBaseUrlHash,
      generation: run.generation,
      grantedScopes: run.grantedScopes,
      patientIdHash: run.patientIdHash,
      ...(run.providerDirectoryEntryId
        ? { providerDirectoryEntryId: run.providerDirectoryEntryId }
        : {}),
      requestedScopes: run.requestedScopes,
      retrievalJobId: run.retrievalJobId,
      retrievalProtocol: run.retrievalProtocol,
      retrievalSlices: run.retrievalSlices,
      runId: run.runId,
      sourceSystem: clinicalSourceSystemSchema.parse(run.sourceSystem),
    };
    checkpoint =
      (await vaultModule.readClinicalFhirRetrievalCheckpoint({
        identity: checkpointIdentity,
        vaultRoot: input.vaultRoot,
      })) ?? emptyRetrievalCheckpoint();
  }

  let hasAdmittedPage = checkpoint.successfulPageCount > checkpoint.pages.length;
  const prefix = new ClinicalRetrievalPrefix(input.vaultRoot);
  let recoveryMayRefetchPages = false;
  const persist = (state = checkpoint) => persistRetrievalCheckpoint({
    checkpoint: recoveryMayRefetchPages ? interruptedPaginationCheckpoint(state) : state, checkpointIdentity, input, vaultModule,
  });
  const persistProgress = async () => { if (!prefix.pending) await persist(); };
  await persist();
  const fetchDocuments = () => fetchPendingClinicalDocuments({
    checkpoint, retrievalProtocol: checkpointIdentity.retrievalProtocol, generation: checkpointIdentity.generation, runId: checkpointIdentity.runId, port, signal: input.signal,
    persist: persistProgress,
    throwIfPreempted: () => throwIfPreempted(input),
  });
  const retrievalWork = checkpointIdentity.retrievalSlices;
  const sourceSystem = clinicalSourceSystemSchema.parse(checkpointIdentity.sourceSystem);
  if (checkpoint.currentResourceIndex > retrievalWork.length) {
    throw new HostedClinicalRecordsRuntimeError(
      "CLINICAL_RECORDS_CHECKPOINT_SCOPE_MISMATCH",
      "Hosted clinical records checkpoint exceeds its retrieval scope.",
    );
  }
  if (recoveringAuthorizationRequired) {
    finalizeAuthorizationRequiredCheckpoint({
      checkpoint,
      retrievalWork,
    });
    await persist();
    throwIfPreempted(input);
  }

  const makeSnapshot = () => {
    const page = checkpoint.pages[0]!;
    const scope = retrievalWork.find((slice) => slice.queryScopeId === page.queryScopeId && slice.sliceId === page.sliceId);
    if (!scope) throw new HostedClinicalRecordsRuntimeError("CLINICAL_RECORDS_SCOPE_UNAVAILABLE", "Clinical page scope is unavailable.");
    const nextPageUrlHash = clinicalPageNextUrlHash(page.content);
    return {
      assertCurrent: () => assertClinicalRecordsRunCurrent({ allowAuthorizationRequired: checkpoint.authorizationRequired, expectedProtocol: checkpointIdentity.retrievalProtocol, input, port }),
      attachments: checkpoint.attachments,
      documentAttachments: checkpoint.documentAttachments,
      batch: {
        runId: checkpointIdentity.retrievalJobId,
        index: checkpoint.batchIndex,
        ...(checkpoint.previousBatch ? { previous: checkpoint.previousBatch } : {}),
        ...(nextPageUrlHash ? { continuesWith: { queryScopeId: page.queryScopeId, sliceId: page.sliceId, pageUrlHash: nextPageUrlHash } } : {}),
      },
      completedRetrievalSlices: [],
      connectionId: checkpointIdentity.connectionId,
      generation: checkpointIdentity.generation,
      fetchedAt: checkpointIdentity.fetchedAt,
      fhirBaseUrlHash: checkpointIdentity.fhirBaseUrlHash,
      grantedScopes: checkpointIdentity.grantedScopes,
      pages: checkpoint.pages,
      patientIdHash: checkpointIdentity.patientIdHash,
      ...(checkpointIdentity.providerDirectoryEntryId ? { providerDirectoryEntryId: checkpointIdentity.providerDirectoryEntryId } : {}),
      requestedScopes: checkpointIdentity.requestedScopes,
      retrievalJobId: `${checkpointIdentity.retrievalJobId}-batch-${checkpoint.batchIndex}`,
      evidenceRepresentation: checkpointIdentity.evidenceRepresentation,
      retrievalProtocol: checkpointIdentity.retrievalProtocol,
      retrievalSlices: [scope],
      signal: input.signal,
      sourceSystem,
      vaultRoot: input.vaultRoot,
    } satisfies ClinicalFhirSnapshotImportInput;
  };
  const publishBatch = async (pageIndex?: number) => {
    const snapshot = makeSnapshot();
    const writer = input.importSnapshot ?? vaultModule.importClinicalFhirSnapshot;
    const result = input.importSnapshot ? await writer(snapshot) : await writer(snapshot, pageIndex);
    if (checkpoint.documentAttachments.some((attachment) => attachment.status === "downloaded") || result.structuredEnrichmentSources?.length) {
      const { enqueueClinicalEnrichment } = await import("@murphai/vault-usecases/clinical-enrichment");
      const { jobId } = await enqueueClinicalEnrichment({
        vaultRoot: input.vaultRoot,
        manifestPath: result.manifestPath,
        manifestSha256: result.manifestSha256,
        structuredSources: result.structuredEnrichmentSources,
        keptAttachments: result.keptDocumentAttachments,
      });
      // Publish durable work before advancing the retrieval cursor. Replaying a
      // saved batch therefore repairs a crash between evidence and admission.
      await admitHostedClinicalEnrichmentWake({
        vaultRoot: input.vaultRoot,
        userId: input.wake.userId,
        jobId,
        ...(checkpointIdentity.retrievalProtocol === CLINICAL_RECEIPT_PROTOCOL
          ? { changeRun: { runId: input.wake.runId, generation: input.wake.generation } } : {}),
        occurredAt: input.wake.occurredAt,
      });
    }
    hasAdmittedPage = true;
    checkpoint.importedCounts.createdCount += result.canonical.createdCount;
    checkpoint.importedCounts.retractedCount += result.canonical.retractedCount;
    checkpoint.importedCounts.skippedExistingCount += result.canonical.skippedExistingCount;
    checkpoint.importedCounts.supersededCount += result.canonical.supersededCount;
    checkpoint.importedCounts.executableDecisionCount += result.executableDecisionCount;
    checkpoint.importedCounts.labResultCount += result.labResultCount;
    checkpoint.importedCounts.rawFileCount += result.rawFileCount;
    checkpoint.importedCounts.reviewDecisionCount += result.reviewDecisionCount;
    checkpoint.importedCounts.incompleteRevisionCount += result.incompleteRevisionCount;
    checkpoint.previousBatch = { manifestPath: result.manifestPath, sha256: result.manifestSha256 };
    checkpoint.batchIndex += 1;
    clearStagedPage(checkpoint);
    await persist();
    throwIfPreempted(input);
  };

  let predecessor: Awaited<ReturnType<ClinicalRecordsVaultModule["checkRepeatedClinicalPage"]>> = null;
  let physicalTip: Pick<ClinicalFhirRetrievalCheckpoint, "batchIndex" | "previousBatch"> | undefined;
  const closeRepeatedSlice = async () => {
    recoveryMayRefetchPages = false;
    if (physicalTip) Object.assign(checkpoint, physicalTip);
    await prefix.clear();
    physicalTip = undefined;
    predecessor = null;
  };
  const flushBatch = async (pageIndex?: number) => {
    if (!checkpoint.pages.length) return;
    await fetchDocuments();
    // Only independent slice roots and their still-unpublished successors can be elided.
    const canCheck = pageIndex !== undefined && !input.importSnapshot && (pageIndex === 0 || prefix.pending);
    const repeated = canCheck ? await vaultModule.checkRepeatedClinicalPage(makeSnapshot(), pageIndex, predecessor?.previous) : null;
    if (repeated) {
      hasAdmittedPage = true;
      if (checkpoint.cursor) {
        // Re-fetching the second page after a crash can select a different third URL.
        // Web counts unique provider URLs. Both runner versions must report partial
        // coverage if recovery can no longer reproduce every fetch from this attempt.
        if (prefix.pending && !recoveryMayRefetchPages) {
          const recovery = await vaultModule.readClinicalFhirRetrievalCheckpoint({ identity: checkpointIdentity, vaultRoot: input.vaultRoot });
          if (!recovery) throw new Error("Missing clinical pagination recovery checkpoint.");
          recoveryMayRefetchPages = true;
          await persist(recovery);
        }
        physicalTip ??= { batchIndex: checkpoint.batchIndex, previousBatch: checkpoint.previousBatch };
        await prefix.append(checkpoint);
        predecessor = repeated;
      } else {
        // The next slice starts at a root. Its physical predecessor is the last published batch.
        await closeRepeatedSlice();
      }
      for (const key of Object.keys(repeated.counts) as (keyof typeof repeated.counts)[]) {
        checkpoint.importedCounts[key] += repeated.counts[key];
      }
      if (checkpoint.cursor) {
        checkpoint.previousBatch = { manifestPath: repeated.previous.manifestPath, sha256: repeated.manifestSha256 };
        checkpoint.batchIndex++;
      }
      clearStagedPage(checkpoint);
      await persistProgress();
      return;
    }
    if (prefix.pending) {
      const current = checkpoint;
      let index = 0;
      // Publish the exact fresh prefix before its changed successor, checkpoint by checkpoint.
      let actual: ClinicalFhirRetrievalCheckpoint | undefined;
      for await (const staged of prefix.pages()) {
        checkpoint = staged;
        if (actual) checkpoint.importedCounts = actual.importedCounts;
        await persist();
        await publishBatch(index++);
        actual = checkpoint;
      }
      recoveryMayRefetchPages = false;
      checkpoint = current;
      checkpoint.importedCounts = actual!.importedCounts;
      await persist();
      physicalTip = undefined;
      predecessor = null;
      await prefix.clear();
    }
    await publishBatch(pageIndex);
  };
  try {
    await flushBatch();
  retrieval: for (
    let resourceIndex = checkpoint.currentResourceIndex;
    resourceIndex < retrievalWork.length;
    resourceIndex += 1
  ) {
    if (checkpoint.authorizationRequired) {
      break;
    }
    const scope = retrievalWork[resourceIndex];
    if (!scope) {
      throw new HostedClinicalRecordsRuntimeError(
        "CLINICAL_RECORDS_SCOPE_UNAVAILABLE",
        "Hosted clinical records retrieval scope is unavailable.",
      );
    }
    throwIfPreempted(input);
    const pageOptions = clinicalPageFetchOptions(input.signal, checkpointIdentity.sourceSystem, scope);
    let completed = false;

    while (!completed) {
      throwIfPreempted(input);
      if (checkpoint.cursor && checkpoint.seenCursors.includes(checkpoint.cursor)) {
        return await terminalFailureAfterClearingCheckpoint({
          hasAdmittedPage, checkpoint,
          checkpointIdentity,
          errorCode: "cursor_cycle",
          input,
          vaultModule,
        });
      }

      const requestedCursor = checkpoint.cursor;
      const pageIndex = currentSlicePageIndex(checkpoint);
      const responsePayload = await port.fetchPage(
        {
          cursor: checkpoint.cursor,
          generation: checkpointIdentity.generation,
          requestId: `cr-${checkpointIdentity.generation}-${resourceIndex + 1}-${checkpoint.pageFetchCount + 1}`,
          queryFingerprint: scope.queryFingerprint,
          queryScopeId: scope.queryScopeId,
          retrievalProtocol: checkpointIdentity.retrievalProtocol,
          sliceId: scope.sliceId,
          resourceType: scope.resourceType,
          runId: checkpointIdentity.runId,
        },
        pageOptions,
      );
      const response = parseHostedClinicalRecordsFetchPageResponse(responsePayload);
      checkpoint.pageFetchCount += 1;
      if (response.status === "unavailable") {
        if (response.retryable) {
          await persistProgress();
          throw new HostedClinicalRecordsRuntimeError(
            "CLINICAL_RECORDS_PAGE_RETRYABLE",
            "Hosted clinical records page is temporarily unavailable.",
          );
        }
        await closeRepeatedSlice();
        if (response.errorCode === HOSTED_CLINICAL_RECORDS_AUTHORIZATION_REQUIRED_ERROR_CODE) {
          finalizeAuthorizationRequiredCheckpoint({ checkpoint, retrievalWork });
        } else {
          checkpoint.errors.push({
            code: response.errorCode,
            message: "Provider did not return this FHIR resource family.",
            ...retrievalIdentityFields(scope),
            resourceType: scope.resourceType,
          });
          checkpoint.pages.splice(checkpoint.resourcePageStartIndex);
          checkpoint.currentResourceIndex = resourceIndex + 1;
          checkpoint.cursor = null;
          checkpoint.resourcePageStartIndex = checkpoint.pages.length;
          checkpoint.seenCursors = [];
          checkpoint.seenPageUrlHashes = [];
        }
        await persistProgress();
        throwIfPreempted(input);
        break;
      }
      checkpoint.successfulPageCount += 1;

      const pageBodyBytes = Buffer.byteLength(response.body, "utf8");
      if (pageBodyBytes > CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES) {
        await closeRepeatedSlice();
        finishIncompleteRetrieval({ checkpoint, retrievalWork, code: "page_size_exceeded" });
        await persistProgress();
        break retrieval;
      }
      let pageResourceCount: number;
      try {
        pageResourceCount = countClinicalFhirPageResources(response.body);
      } catch {
        return await terminalFailureAfterClearingCheckpoint({
          hasAdmittedPage, checkpoint,
          checkpointIdentity,
          errorCode: "invalid_fhir_page",
          input,
          vaultModule,
        });
      }
      if (pageResourceCount > CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE) {
        await closeRepeatedSlice();
        finishIncompleteRetrieval({
          checkpoint,
          retrievalWork,
          code: "page_resource_limit_exceeded",
        });
        await persistProgress();
        break retrieval;
      }
      if (response.pageUrlHash && checkpoint.seenPageUrlHashes.includes(response.pageUrlHash)) {
        return await terminalFailureAfterClearingCheckpoint({
          hasAdmittedPage, checkpoint,
          checkpointIdentity,
          errorCode: "cursor_cycle",
          input,
          vaultModule,
        });
      }
      if (
        clinicalFhirPageHasIncompleteSearchOutcome(response.body, { ignorePatientAccessNotices: true }) &&
        !checkpoint.errors.some(
          (error) =>
            error.code === "provider-search-incomplete" &&
            error.resourceType === scope.resourceType &&
            error.queryScopeId === retrievalIdentityFields(scope).queryScopeId &&
            error.sliceId === retrievalIdentityFields(scope).sliceId,
        )
      ) {
        checkpoint.errors.push({
          code: "provider-search-incomplete",
          message: "The provider reported incomplete search results.",
          ...retrievalIdentityFields(scope),
          resourceType: scope.resourceType,
        });
      }
      checkpoint.totalResourceCount += pageResourceCount;
      checkpoint.totalBodyBytes += pageBodyBytes;
      checkpoint.pages.push({
        content: response.body,
        ...(response.pageUrlHash ? { pageUrlHash: response.pageUrlHash } : {}),
        ...retrievalIdentityFields(scope),
        resourceType: scope.resourceType,
      });
      stageClinicalPageDocuments({ body: response.body, checkpoint, documents: response.documents });
      if (requestedCursor) {
        checkpoint.seenCursors.push(requestedCursor);
      }
      if (response.pageUrlHash) {
        checkpoint.seenPageUrlHashes.push(response.pageUrlHash);
      }
      checkpoint.cursor = response.nextCursor;
      completed = checkpoint.cursor === null;
      if (completed) {
        checkpoint.completedRetrievalSlices.push(retrievalIdentityFields(scope));
        checkpoint.currentResourceIndex = resourceIndex + 1;
        checkpoint.resourcePageStartIndex = checkpoint.pages.length;
        checkpoint.seenCursors = [];
        checkpoint.seenPageUrlHashes = [];
      }
      await persistProgress();
      await flushBatch(pageIndex);
      throwIfPreempted(input);
    }

    if (checkpoint.authorizationRequired) {
      break;
    }
  }

  } catch (error) {
    if (isClinicalFhirSnapshotRejectedError(error)) {
      await clearRetrievalCheckpoint({ checkpointIdentity, input, vaultModule });
      const failure = terminalFailure({
        hasAdmittedPage,
        counts: checkpointOutcomeCounts(checkpoint, checkpointIdentity),
        checkpointIdentity,
        errorCode: "snapshot_rejected",
      });
      return failure;
    }
    if (error instanceof HostedClinicalRecordsRunNoLongerCurrentError) {
      await clearRetrievalCheckpoint({ checkpointIdentity, input, vaultModule });
      return {
        counts: emptyCounts(),
        outcome: null,
        status: "unavailable",
      };
    }
    throw error;
  } finally {
    await prefix.clear();
  }
  await clearRetrievalCheckpoint({ checkpointIdentity, input, vaultModule });
  const { incompleteRevisionCount, ...importedCounts } = checkpoint.importedCounts;
  const counts: HostedClinicalRecordsOutcomeCounts = {
    ...importedCounts,
    fetchedPageCount: checkpoint.successfulPageCount,
    fetchedResourceFamilyCount: completedResourceFamilyCount(checkpoint, checkpointIdentity),
  };
  const status =
    checkpoint.errors.length > 0 || incompleteRevisionCount > 0
      ? "partial"
      : "completed";
  const firstError = primaryRetrievalError(checkpoint);
  const outcome = {
    ...await terminalClinicalProof(checkpointIdentity.retrievalProtocol, checkpoint, input),
    counts,
    ...(checkpoint.authorizationRequired
      ? { errorCode: HOSTED_CLINICAL_RECORDS_AUTHORIZATION_REQUIRED_ERROR_CODE }
      : firstError
        ? { errorCode: firstError.code }
        : incompleteRevisionCount > 0
          ? { errorCode: "incomplete-source-revision" }
          : {}),
    generation: checkpointIdentity.generation,
    ...retrievalOutcomeIdentity(checkpointIdentity),
    runId: checkpointIdentity.runId,
    status,
  } satisfies HostedClinicalRecordsRecordOutcomeRequest;
  return { counts, outcome, status };
}

async function terminalClinicalProof(protocol: ClinicalRetrievalProtocol, checkpoint: ClinicalFhirRetrievalCheckpoint,
  input: { vaultRoot: string; wake: HostedExecutionClinicalRecordsSyncRequestedWake }) {
  if (protocol !== CLINICAL_RECEIPT_PROTOCOL || checkpoint.authorizationRequired) return {};
  return await hasClinicalRunChanges(input.vaultRoot, input.wake.runId) ? { hasChangeReceipt: true as const } : {};
}

async function loadClinicalRecordsVaultModule(): Promise<ClinicalRecordsVaultModule> {
  return await loadRuntimeModule<ClinicalRecordsVaultModule>(
    CLINICAL_RECORDS_VAULT_MODULE_SPECIFIER,
  );
}

const PAGINATION_REPLAYED = "pagination-replayed";

function primaryRetrievalError(checkpoint: ClinicalFhirRetrievalCheckpoint) {
  return checkpoint.errors.find(error => error.code !== PAGINATION_REPLAYED) ?? checkpoint.errors[0];
}

function interruptedPaginationCheckpoint(checkpoint: ClinicalFhirRetrievalCheckpoint): ClinicalFhirRetrievalCheckpoint {
  if (checkpoint.errors.length) return checkpoint;
  return { ...checkpoint, errors: [{ code: PAGINATION_REPLAYED, message: "The interrupted search may have returned different continuation pages." }] };
}

function currentSlicePageIndex(checkpoint: ClinicalFhirRetrievalCheckpoint) {
  return checkpoint.cursor ? checkpoint.seenCursors.length + 1 : 0;
}

function clearStagedPage(checkpoint: ClinicalFhirRetrievalCheckpoint) {
  checkpoint.pages = [];
  checkpoint.attachments = [];
  checkpoint.documentAttachments = [];
  checkpoint.totalBodyBytes = 0;
  checkpoint.totalResourceCount = 0;
  checkpoint.resourcePageStartIndex = 0;
}

function emptyRetrievalCheckpoint(): ClinicalFhirRetrievalCheckpoint {
  return {
    batchIndex: 0,
    importedCounts: { createdCount: 0, executableDecisionCount: 0, labResultCount: 0, rawFileCount: 0, retractedCount: 0, reviewDecisionCount: 0, skippedExistingCount: 0, supersededCount: 0, incompleteRevisionCount: 0 },
    attachments: [],
    documentAttachments: [],
    pendingDocuments: [],
    authorizationRequired: false,
    completedRetrievalSlices: [],
    currentResourceIndex: 0,
    cursor: null,
    errors: [],
    pageFetchCount: 0,
    pages: [],
    resourcePageStartIndex: 0,
    seenCursors: [],
    seenPageUrlHashes: [],
    successfulPageCount: 0,
    totalBodyBytes: 0,
    totalResourceCount: 0,
  };
}

function finalizeAuthorizationRequiredCheckpoint(input: {
  checkpoint: ClinicalFhirRetrievalCheckpoint;
  retrievalWork: readonly ClinicalFhirRetrievalWork[];
}): void {
  if (input.checkpoint.authorizationRequired) {
    return;
  }
  input.checkpoint.authorizationRequired = true;
  finishIncompleteRetrieval({ ...input, code: HOSTED_CLINICAL_RECORDS_AUTHORIZATION_REQUIRED_ERROR_CODE });
}

function finishIncompleteRetrieval(input: {
  checkpoint: ClinicalFhirRetrievalCheckpoint;
  retrievalWork: readonly ClinicalFhirRetrievalWork[];
  code: string;
}): void {
  const remaining = input.retrievalWork.slice(input.checkpoint.currentResourceIndex);

  input.checkpoint.currentResourceIndex = input.retrievalWork.length;
  input.checkpoint.cursor = null;
  input.checkpoint.resourcePageStartIndex = input.checkpoint.pages.length;
  input.checkpoint.seenCursors = [];
  input.checkpoint.seenPageUrlHashes = [];
  for (const [index, scope] of remaining.entries()) {
    input.checkpoint.errors.push({
      code: index === 0 ? input.code : "not-attempted",
      message: index === 0 ? "Provider retrieval could not finish this query." : "Retrieval stopped before this query.",
      ...retrievalIdentityFields(scope),
      resourceType: scope.resourceType,
    });
  }
}

function retrievalIdentityFields(scope: ClinicalFhirRetrievalWork): { queryScopeId: string; sliceId: string } {
  return { queryScopeId: scope.queryScopeId, sliceId: scope.sliceId };
}

function completedResourceFamilyCount(checkpoint: ClinicalFhirRetrievalCheckpoint, identity: ClinicalFhirRetrievalCheckpointIdentity): number {
  const completed = new Set(checkpoint.completedRetrievalSlices.map((slice) => `${slice.queryScopeId}\n${slice.sliceId}`));
  return new Set(identity.retrievalSlices.filter((slice) => completed.has(`${slice.queryScopeId}\n${slice.sliceId}`)).map((slice) => slice.resourceType)).size;
}

function unavailableClinicalRecordsSync(): HostedClinicalRecordsSyncMetrics {
  return {
    counts: emptyCounts(),
    outcome: null,
    status: "unavailable",
  };
}

async function persistRetrievalCheckpoint(input: {
  checkpoint: ClinicalFhirRetrievalCheckpoint;
  checkpointIdentity: ClinicalFhirRetrievalCheckpointIdentity;
  input: { vaultRoot: string };
  vaultModule: ClinicalRecordsVaultModule;
}): Promise<void> {
  await input.vaultModule.writeClinicalFhirRetrievalCheckpoint({
    checkpoint: input.checkpoint,
    identity: input.checkpointIdentity,
    vaultRoot: input.input.vaultRoot,
  });
}

async function clearRetrievalCheckpoint(input: {
  checkpointIdentity: ClinicalFhirRetrievalCheckpointIdentity;
  input: { vaultRoot: string };
  vaultModule: ClinicalRecordsVaultModule;
}): Promise<void> {
  await input.vaultModule.clearClinicalFhirRetrievalCheckpoint({
    identity: input.checkpointIdentity,
    vaultRoot: input.input.vaultRoot,
  });
}

async function terminalFailureAfterClearingCheckpoint(input: {
  hasAdmittedPage: boolean;
  checkpoint: ClinicalFhirRetrievalCheckpoint;
  checkpointIdentity: ClinicalFhirRetrievalCheckpointIdentity;
  errorCode: string;
  input: {
    vaultRoot: string;
    wake: HostedExecutionClinicalRecordsSyncRequestedWake;
  };
  vaultModule: ClinicalRecordsVaultModule;
}): Promise<HostedClinicalRecordsSyncMetrics> {
  await clearRetrievalCheckpoint(input);
  return terminalFailure({
    hasAdmittedPage: input.hasAdmittedPage,
    counts: checkpointOutcomeCounts(input.checkpoint, input.checkpointIdentity),
    checkpointIdentity: input.checkpointIdentity,
    errorCode: input.errorCode,
  });
}

async function assertClinicalRecordsRunCurrent(input: {
  allowAuthorizationRequired: boolean;
  expectedProtocol: ClinicalRetrievalProtocol;
  input: {
    signal: AbortSignal | null;
    shouldYieldClinicalRecords?: (() => boolean) | null;
    wake: HostedExecutionClinicalRecordsSyncRequestedWake;
  };
  port: HostedRuntimeClinicalRecordsPort;
}): Promise<void> {
  throwIfPreempted(input.input);
  const payload = await input.port.readRun(
    {
      generation: input.input.wake.generation,
      runId: input.input.wake.runId,
    },
    { signal: input.input.signal },
  );
  const response = parseHostedClinicalRecordsReadRunResponse(payload);
  if (response.status === "unavailable") {
    if (
      input.allowAuthorizationRequired
      && response.errorCode === HOSTED_CLINICAL_RECORDS_AUTHORIZATION_REQUIRED_ERROR_CODE
    ) {
      throwIfPreempted(input.input);
      return;
    }
    if (response.retryable) {
      throw new HostedClinicalRecordsRuntimeError(
        "CLINICAL_RECORDS_RUN_RETRYABLE",
        "Hosted clinical records run is temporarily unavailable.",
      );
    }
    throw new HostedClinicalRecordsRunNoLongerCurrentError();
  }
  assertRunMatchesWake(response.run, input.input.wake);
  if (response.run.retrievalProtocol !== input.expectedProtocol) throw new HostedClinicalRecordsRunNoLongerCurrentError();
  throwIfPreempted(input.input);
}

class HostedClinicalRecordsRunNoLongerCurrentError extends Error {
  constructor() {
    super("Hosted clinical records run is no longer current.");
    this.name = "HostedClinicalRecordsRunNoLongerCurrentError";
  }
}

function assertRunMatchesWake(
  run: HostedClinicalRecordsRunDescriptor,
  wake: HostedExecutionClinicalRecordsSyncRequestedWake,
): void {
  if (run.runId !== wake.runId || run.generation !== wake.generation) {
    throw new HostedClinicalRecordsRuntimeError(
      "CLINICAL_RECORDS_RUN_POINTER_MISMATCH",
      "Hosted clinical records run does not match its mailbox pointer.",
    );
  }
}

function isClinicalRecordsPreemption(error: unknown): boolean {
  return error instanceof HostedClinicalRecordsRuntimeError
    && error.code === "CLINICAL_RECORDS_FOREGROUND_PREEMPTED";
}

function throwIfPreempted(input: {
  signal: AbortSignal | null;
  shouldYieldClinicalRecords?: (() => boolean) | null;
}): void {
  if (input.shouldYieldClinicalRecords?.() === true) {
    throw new HostedClinicalRecordsRuntimeError(
      "CLINICAL_RECORDS_FOREGROUND_PREEMPTED",
      "Hosted clinical records sync yielded to foreground work.",
    );
  }
  input.signal?.throwIfAborted();
}

function terminalFailure(input: {
  hasAdmittedPage: boolean;
  checkpointIdentity: ClinicalFhirRetrievalCheckpointIdentity;
  counts: HostedClinicalRecordsOutcomeCounts;
  errorCode: string;
}): HostedClinicalRecordsSyncMetrics {
  const status = input.hasAdmittedPage ? "partial" : "failed";
  return {
    counts: input.counts,
    outcome: {
      counts: input.counts,
      errorCode: input.errorCode,
      generation: input.checkpointIdentity.generation,
      ...retrievalOutcomeIdentity(input.checkpointIdentity),
      runId: input.checkpointIdentity.runId,
      status,
    },
    status,
  };
}

function retrievalOutcomeIdentity(
  identity: ClinicalFhirRetrievalCheckpointIdentity,
): {
  retrievalProtocol: ClinicalRetrievalProtocol;
  retrievalSlices: Array<{ queryScopeId: string; sliceId: string }>;
} {
  return {
    retrievalProtocol: identity.retrievalProtocol,
    retrievalSlices: identity.retrievalSlices.map((slice) => ({
      queryScopeId: slice.queryScopeId,
      sliceId: slice.sliceId,
    })),
  };
}

function isClinicalFhirSnapshotRejectedError(error: unknown): error is Error & {
  code: "CLINICAL_FHIR_SNAPSHOT_REJECTED";
} {
  return error instanceof Error
    && "code" in error
    && error.code === "CLINICAL_FHIR_SNAPSHOT_REJECTED";
}

function checkpointOutcomeCounts(checkpoint: ClinicalFhirRetrievalCheckpoint, identity: ClinicalFhirRetrievalCheckpointIdentity): HostedClinicalRecordsOutcomeCounts {
  const { incompleteRevisionCount: _incompleteRevisionCount, ...counts } = checkpoint.importedCounts;
  return {
    ...counts,
    fetchedPageCount: checkpoint.successfulPageCount,
    fetchedResourceFamilyCount: completedResourceFamilyCount(checkpoint, identity),
  };
}

function emptyCounts(): HostedClinicalRecordsOutcomeCounts {
  return {
    createdCount: 0,
    executableDecisionCount: 0,
    fetchedPageCount: 0,
    fetchedResourceFamilyCount: 0,
    rawFileCount: 0,
    retractedCount: 0,
    reviewDecisionCount: 0,
    skippedExistingCount: 0,
    supersededCount: 0,
  };
}

function loadRuntimeModule<TModule>(specifier: string): Promise<TModule> {
  return import(specifier) as Promise<TModule>;
}

class HostedClinicalRecordsRuntimeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "HostedClinicalRecordsRuntimeError";
  }
}

function clinicalPageNextUrlHash(content: string): string | undefined {
  const page: unknown = JSON.parse(content);
  if (!page || typeof page !== "object" || !("link" in page) || !Array.isArray(page.link)) return undefined;
  for (const link of page.link) {
    if (link && typeof link === "object" && "relation" in link && link.relation === "next" && "url" in link && typeof link.url === "string") {
      return createHash("sha256").update(link.url, "utf8").digest("hex");
    }
  }
  return undefined;
}
