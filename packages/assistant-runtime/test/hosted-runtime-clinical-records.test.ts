import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  CLINICAL_FHIR_MAX_RETRIEVAL_SLICES,
  CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE,
  CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES,
} from "@murphai/clinical-records";
import { deleteEvent, findEventByExternalRef, importEventBatch, initializeVault } from "@murphai/core";
import {
  HOSTED_CLINICAL_RECORDS_AUTHORIZATION_REQUIRED_ERROR_CODE,
  parseHostedClinicalRecordsRecordOutcomeRequest,
  type HostedClinicalRecordsRunDescriptor,
} from "@murphai/hosted-execution/clinical-records";
import {
  importClinicalFhirSnapshot,
  readClinicalFhirRetrievalCheckpointForRun,
} from "@murphai/vault-usecases/clinical-records";
import { listCanonicalEntities } from "@murphai/query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { importAppleClinicalWake } from "../src/hosted-runtime/events/apple-clinical.ts";
import { runHostedClinicalRecordsSyncWakeLane } from "../src/hosted-runtime/clinical-records-maintenance.ts";
import { readHostedSystemMailboxState } from "../src/hosted-runtime/system-mailbox-state.ts";
import { applyClinicalEnrichmentProposals, persistClinicalEnrichmentProposals, readClinicalEnrichmentStatus, readNextClinicalEnrichment } from "@murphai/vault-usecases/clinical-enrichment";
import type { HostedRuntimeClinicalRecordsPort } from "../src/hosted-runtime/platform.ts";

const HASH = "a".repeat(64);
const RUN: HostedClinicalRecordsRunDescriptor = {
  retrievalProtocol: "query-slices-v2",
  connectionId: "connection_1",
  fetchedAt: "2026-07-10T12:00:00.000Z",
  fhirBaseUrlHash: hash("https://ehr.example.test/fhir"),
  generation: 1,
  grantedScopes: ["patient/Observation.read"],
  patientIdHash: hash("patient-1"),
  requestedScopes: ["patient/Observation.read"],
  retrievalJobId: "clinical_run_1",
  retrievalSlices: [{ queryScopeId: "observation", sliceId: "whole", coverage: "whole-family", queryFingerprint: HASH, resourceType: "Observation" }],
  runId: "clinical_run_1",
  sourceSystem: "epic-fhir",
};
const WAKE = {
  eventId: "clinical-sync-1", generation: 1,
  kind: "clinical-records.sync-requested" as const,
  occurredAt: "2026-07-10T12:00:00.000Z",
  runId: "clinical_run_1", userId: "member_1",
};
type ImportSnapshot = NonNullable<Parameters<typeof runHostedClinicalRecordsSyncWakeLane>[0]["importSnapshot"]>;
let vaultRoot: string;
beforeEach(async () => { vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-runtime-")); });
afterEach(async () => { vi.useRealTimers(); await rm(vaultRoot, { force: true, recursive: true }); });

describe("hosted clinical records maintenance", () => {
  it.each(["published anchor", "damaged progress", "damaged first page", "torn append"])(
    "resumes the second slice after a %s", async fault => {
      await initializeVault({ vaultRoot, timezone: "UTC" });
      let run = createQueryRun(["series", "correction"]);
      let pause = false;
      const url = (n: number) => `https://ehr.example.test/fhir/Observation?page=${n}`;
      const port = createPort({ readRun: async () => ({ status: "ready", run }), fetchPage: async request => {
        const page = Number(request.cursor ?? 0);
        if (pause && page === 2) throw new Error("Interrupted continuation");
        const series = request.queryScopeId === "series";
        const next = series && page < 2 ? String(page + 1) : null;
        const resource = lab(`${request.queryScopeId}-${page}`);
        if (!series || (fault === "damaged first page" && page === 2)) {
          resource.valueQuantity.value += run.generation;
          resource.meta.lastUpdated = run.fetchedAt;
        }
        return { status: "page", body: bundle([resource], next ? url(page + 1) : undefined), nextCursor: next,
          ...(page ? { pageUrlHash: hash(url(page)) } : {}) };
      } });
      const sync = () => runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot,
        wake: { ...WAKE, runId: run.runId, generation: run.generation } });
      await sync();
      run = { ...run, runId: "roll-forward", retrievalJobId: "roll-forward", generation: 2, fetchedAt: "2026-10-02T12:00:00.000Z" };
      pause = true;
      await expect(sync()).rejects.toThrow("Interrupted continuation");
      pause = false;
      const prefix = path.join(vaultRoot, ".runtime/operations/clinical-records/retrieval-resume", hash(run.connectionId), "prefix");
      const firstManifest = path.join(vaultRoot, "raw/clinical/fhir", run.connectionId, run.retrievalJobId + "-batch-0/manifest.json");
      let published;
      if (fault === "published anchor") {
        const anchor = (await readClinicalFhirRetrievalCheckpointForRun({ vaultRoot, identity: run }))!.checkpoint;
        const scope = run.retrievalSlices[0]!;
        await importClinicalFhirSnapshot({ ...run, retrievalSlices: [scope], vaultRoot, pages: anchor.pages,
          attachments: anchor.attachments, documentAttachments: anchor.documentAttachments, completedRetrievalSlices: [],
          retrievalJobId: run.retrievalJobId + "-batch-0", batch: { runId: run.retrievalJobId, index: 0,
            continuesWith: { queryScopeId: scope.queryScopeId, sliceId: scope.sliceId, pageUrlHash: hash(url(1)) } } });
        published = await readFile(firstManifest, "utf8");
      } else if (fault === "torn append") {
        await copyFile(path.join(prefix, "0.json"), path.join(prefix, "2.json"));
      } else if (fault === "damaged first page") {
        const file = path.join(prefix, "0.json");
        const page = JSON.parse(await readFile(file, "utf8"));
        page.manifestContent = page.manifestContent.replace('"queryScopeId": "series"', '"queryScopeId": "correction"');
        await writeFile(file, JSON.stringify(page));
      } else {
        await writeFile(path.join(prefix, "progress.json"), "{");
      }
      const result = await sync();
      expect(result.counts.supersededCount).toBe(fault === "damaged first page" ? 2 : 1);
      expect(result.outcome?.errorCode).toBe(fault === "torn append" ? undefined : "pagination-replayed");
      if (published) expect(await readFile(firstManifest, "utf8")).toBe(published);
      if (fault !== "torn append") {
        const last = JSON.parse(await readFile(firstManifest.replace("-batch-0/", "-batch-3/"), "utf8"));
        expect(last.retrievalSlices[0].queryScopeId).toBe("correction");
        expect(last.batch.previous.manifestPath).toContain("-batch-2/");
      }
      await expect(stat(prefix)).rejects.toMatchObject({ code: "ENOENT" });
    });

  it.each(["{", JSON.stringify({ schema: "future-checkpoint" })])("discards an unreadable obsolete checkpoint", async content => {
    const root = path.join(vaultRoot, ".runtime/operations/clinical-records");
    await mkdir(root, { recursive: true });
    const file = path.join(root, hash(WAKE.runId + "\n" + WAKE.generation) + ".json");
    await writeFile(file, content);
    const port = createPort({ readRun: async () => ({ status: "unavailable", retryable: false, errorCode: "run-already-terminal" }) });
    expect(await run(port, successfulImport())).toMatchObject({ status: "unavailable", outcome: null });
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(port.fetchPage).not.toHaveBeenCalled();
  });

  it.each([false, true])("stores each accepted document once and resumes with pending page corruption=%s", async corrupt => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    let descriptor = documentRun();
    let paused = false;
    let interruptNext = false;
    let pauseAfterDownload = true;
    const url = (p: number) => `https://ehr.example.test/fhir/DocumentReference?page=${p}`;
    const content = (id: string) => documentResponse(id + "x".repeat(1_000_000));
    const port = createPort({ readRun: async () => ({ status: "ready", run: descriptor }), fetchPage: async request => {
      const page = Number(request.cursor ?? 0);
      if (interruptNext && page === 5) throw new Error("Interrupted at next page");
      const id = "doc-" + page;
      const body = bundle([{ resourceType: "DocumentReference", id, status: "current", meta: { lastUpdated: RUN.fetchedAt },
        subject: { reference: "Patient/patient-1" }, date: RUN.fetchedAt, content: [{ attachment: { contentType: "text/plain", url: "Binary/" + id } }] }],
        page < 5 ? url(page + 1) : undefined);
      return { status: "page", body, nextCursor: page < 5 ? String(page + 1) : null, ...(page ? { pageUrlHash: hash(url(page)) } : {}),
        documents: [{ parentPageSha256: hash(body), resourceType: "DocumentReference", resourceId: id, attachmentIndex: 0, ticket: id }] };
    }, fetchDocument: async ({ ticket }) => {
      if (descriptor.generation === 2 && ticket === "doc-4" && pauseAfterDownload) paused = true;
      return content(ticket);
    } });
    const sync = () => runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot,
      wake: { ...WAKE, generation: descriptor.generation, runId: descriptor.runId }, shouldYieldClinicalRecords: () => paused });
    await sync();
    await drainClinicalEnrichment();
    descriptor = { ...descriptor, generation: 2, runId: "doc-repeat", retrievalJobId: "doc-repeat", fetchedAt: "2026-10-02T12:00:00.000Z" };
    port.fetchDocument.mockClear();
    expect((await sync()).status).toBe("yielded");
    const root = path.join(vaultRoot, ".runtime/operations/clinical-records");
    const anchor = hash("doc-repeat\n2") + ".json";
    const entries = (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()
      && (entry.name === anchor || path.basename(entry.parentPath) === "prefix"));
    const files = await Promise.all(entries.map(entry => readFile(path.join(entry.parentPath, entry.name), "utf8")));
    const tickets = Array.from({ length: 6 }, (_, index) => "doc-" + index);
    const copies = tickets.map(id => files.reduce((n, file) => n + file.split(content(id).contentBase64).length - 1, 0));
    console.info("Clinical document checkpoint", { files: files.length, bytes: files.reduce((n, f) => n + Buffer.byteLength(f), 0), copies });
    expect(copies).toEqual([1, 1, 1, 1, 1, 0]);
    const progress = path.join(root, "retrieval-resume", hash(descriptor.connectionId), "prefix/progress.json");
    const beforeAppend = await readFile(progress);
    expect(beforeAppend.includes(content("doc-4").contentBase64)).toBe(false);
    paused = false;
    pauseAfterDownload = false;
    if (corrupt) {
      const file = path.join(path.dirname(progress), "4.json");
      const pending = JSON.parse(await readFile(file, "utf8"));
      pending.pages[0].pageUrlHash = hash("different continuation");
      await writeFile(file, JSON.stringify(pending));
      const result = await sync();
      expect(result).toMatchObject({ status: "partial", outcome: { errorCode: "pagination-replayed" }, counts: { fetchedPageCount: 6 } });
      expect(result.counts.rawFileCount).toBeGreaterThan(0);
      return;
    }
    interruptNext = true;
    await expect(sync()).rejects.toThrow("Interrupted at next page");
    // The verified page is on disk, but its progress update was lost.
    await writeFile(progress, beforeAppend);
    interruptNext = false;
    expect(await sync()).toMatchObject({ status: "completed", counts: { fetchedPageCount: 6, rawFileCount: 0 } });
    expect(port.fetchDocument.mock.calls.map(([request]) => request.ticket)).toEqual(tickets);
  });

  it.each([true, false])("resumes a pending v4 page or a physical eager continuation (baseline indexed=%s)", async indexed => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const nextUrl = "https://ehr.example.test/fhir/Observation?page=two";
    let descriptor = RUN;
    let interrupt: AbortController | undefined;
    const port = createPort({
      readRun: async () => ({ status: "ready", run: descriptor }),
      fetchPage: async request => {
        if (!request.cursor) return { status: "page", body: bundle([lab("stable")], nextUrl), nextCursor: "next" };
        if (interrupt) {
          interrupt.abort();
          throw interrupt.signal.reason;
        }
        return { status: "page", body: bundle([lab("second")]), pageUrlHash: hash(nextUrl), nextCursor: null };
      },
    });
    const eager: ImportSnapshot = snapshot => importClinicalFhirSnapshot(snapshot);
    await runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, wake: WAKE, importSnapshot: indexed ? undefined : eager });
    descriptor = { ...RUN, generation: 2, runId: "resume-check", retrievalJobId: "resume-check", fetchedAt: "2026-08-09T12:00:00.000Z" };
    const wake = { ...WAKE, runId: descriptor.runId, generation: descriptor.generation };
    interrupt = new AbortController();
    const yielded = await runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, wake,
      signal: interrupt.signal });
    expect(yielded.status).toBe("yielded");
    const saved = await readClinicalFhirRetrievalCheckpointForRun({ identity: wake, vaultRoot });
    expect(saved?.checkpoint).toMatchObject({ batchIndex: indexed ? 0 : 1, cursor: "next" });
    expect(saved?.checkpoint.pages.length).toBe(indexed ? 1 : 0);
    interrupt = undefined;
    const resumed = await runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, wake });
    expect(resumed).toMatchObject({ status: "completed", counts: { skippedExistingCount: 2, fetchedPageCount: 2 } });
    expect(await readClinicalFhirRetrievalCheckpointForRun({ identity: wake, vaultRoot })).toBeNull();
  });

  it.each([true, false])("resumes a rotated continuation with the durable prefix available=%s", async available => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    let descriptor = RUN;
    let attempt = 1;
    let interrupt: AbortController | undefined;
    const countedUrls = new Set<string>();
    const port = createPort({ readRun: async () => ({ status: "ready", run: descriptor }), fetchPage: async request => {
      const page = request.cursor ? Number(request.cursor.slice(-1)) : 1;
      if (page === 4 && interrupt) {
        interrupt.abort();
        throw interrupt.signal.reason;
      }
      countedUrls.add(request.cursor ?? "first");
      const next = page === 4 ? null : `https://ehr.example.test/fhir/Observation?token=${page === 1 ? 0 : attempt}-${page + 1}`;
      return { status: "page", body: bundle([lab(`page-${page}`)], next ?? undefined), nextCursor: next,
        ...(request.cursor ? { pageUrlHash: hash(request.cursor) } : {}) };
    } });
    await runHostedClinicalRecordsSyncWakeLane({ vaultRoot, clinicalRecordsPort: port, wake: WAKE });
    countedUrls.clear();
    const runId = "interrupted-continuations";
    descriptor = { ...RUN, runId, retrievalJobId: runId, fetchedAt: "2026-10-25T12:00:00.000Z" };
    const wake = { ...WAKE, runId };
    interrupt = new AbortController();
    expect((await runHostedClinicalRecordsSyncWakeLane({ vaultRoot, clinicalRecordsPort: port, wake, signal: interrupt.signal })).status).toBe("yielded");
    interrupt = undefined;
    attempt++;
    if (!available) await rm(path.join(vaultRoot, ".runtime/operations/clinical-records/retrieval-resume", hash(RUN.connectionId), "prefix"), { recursive: true });
    const resumed = await runHostedClinicalRecordsSyncWakeLane({ vaultRoot, clinicalRecordsPort: port, wake });
    expect(countedUrls.size).toBe(available ? 4 : 5);
    expect(resumed).toMatchObject({ status: available ? "completed" : "partial", counts: { fetchedPageCount: 4, skippedExistingCount: 4, rawFileCount: 0 },
      outcome: { ...(available ? {} : { errorCode: "pagination-replayed" }), retrievalSlices: [{ queryScopeId: "observation", sliceId: "whole" }] } });
  });

  it.each(["foreground", "abort", "retry", "crash", "reauth", "reauth-on-resume", "reauth-after-last-document", "revoked"] as const)(
    "keeps accepted documents and live authority during a lookahead %s", async interruption => {
      await initializeVault({ vaultRoot, timezone: "UTC" });
      const url = (i: number) => `https://ehr.example.test/fhir/DocumentReference?page=${i}`;
      let day = 1;
      let paused = false;
      let reauth = false;
      let revoked = false;
      let interrupt = true;
      const controller = new AbortController();
      const descriptor = () => ({ ...documentRun(), generation: day, runId: `document-pass-${day}`,
        retrievalJobId: `document-pass-${day}`, fetchedAt: `2026-10-0${day}T12:00:00.000Z` });
      const tickets: string[] = [];
      const pages: number[] = [];
      const port = createPort({
        readRun: async () => revoked ? { status: "unavailable", retryable: false, errorCode: "connection-inactive" }
          : reauth ? { status: "unavailable", retryable: false, errorCode: "authorization-required" } : { status: "ready", run: descriptor() },
        fetchPage: async request => {
          const n = Number(request.cursor ?? 0);
          const id = `document-${n}`;
          const body = bundle([{ resourceType: "DocumentReference", id, status: "current", meta: { lastUpdated: RUN.fetchedAt },
            subject: { reference: "Patient/patient-1" }, date: RUN.fetchedAt,
            content: [{ attachment: { contentType: "text/plain", url: "Binary/" + id } }] }], n < 3 ? url(n + 1) : undefined);
          pages.push(n);
          return { status: "page", body, nextCursor: n < 3 ? String(n + 1) : null, ...(n ? { pageUrlHash: hash(url(n)) } : {}),
            documents: [{ parentPageSha256: hash(body), resourceType: "DocumentReference", resourceId: id, attachmentIndex: 0, ticket: id }] };
        },
        fetchDocument: async ({ ticket }) => {
          if (day === 2 && interrupt && ticket === (interruption === "reauth-after-last-document" ? "document-3" : "document-2")) {
            if (interruption === "retry" || interruption === "reauth-on-resume") return { status: "unavailable", retryable: true, errorCode: "temporarily-unavailable" };
            if (interruption === "crash") throw new Error("Injected transport interruption");
            if (interruption === "reauth") {
              reauth = true;
              return { status: "unavailable", retryable: false, errorCode: "authorization-required" };
            }
            if (interruption === "foreground" || interruption === "reauth-after-last-document" || interruption === "revoked") paused = true;
            else controller.abort();
          }
          tickets.push(ticket);
          return documentResponse("Synthetic document " + ticket);
        },
      });
      const writer = vi.fn(importClinicalFhirSnapshot);
      const sync = (signal?: AbortSignal) => runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, importSnapshot: writer,
        wake: { ...WAKE, runId: descriptor().runId, generation: day }, signal, shouldYieldClinicalRecords: () => paused });
      expect((await sync()).status).toBe("completed");
      await drainClinicalEnrichment();
      day++;
      tickets.length = pages.length = 0;
      writer.mockClear();
      let result;
      if (interruption === "reauth") result = await sync();
      else {
        const first = sync(controller.signal);
        if (["foreground", "abort", "reauth-after-last-document", "revoked"].includes(interruption)) expect((await first).status).toBe("yielded");
        else await expect(first).rejects.toThrow();
        interrupt = paused = false;
        reauth = interruption === "reauth-on-resume" || interruption === "reauth-after-last-document";
        revoked = interruption === "revoked";
        result = await sync();
      }
      if (revoked) {
        expect(result).toMatchObject({ status: "unavailable", outcome: null });
        const root = path.join(vaultRoot, ".runtime/operations/clinical-records/retrieval-resume", hash(RUN.connectionId));
        expect(await readdir(root)).toEqual(["outcome.json"]);
        expect(writer).not.toHaveBeenCalled();
      } else if (interruption === "reauth-after-last-document") {
        expect(result).toMatchObject({ status: "partial", outcome: { errorCode: "authorization-required" }, counts: { rawFileCount: 0, fetchedPageCount: 4 } });
        expect(await sync()).toEqual(result);
        expect(tickets).toEqual(["document-0", "document-1", "document-2", "document-3"]);
        expect(writer).not.toHaveBeenCalled();
      } else if (reauth) {
        expect(result).toMatchObject({ status: "partial", outcome: { errorCode: "authorization-required" }, counts: { fetchedPageCount: 3 } });
        expect(pages).toEqual([0, 1, 2]);
        expect(tickets).toEqual(["document-0", "document-1"]);
        expect(await sync()).toEqual(result);
        expect(writer).toHaveBeenCalledTimes(3);
      } else {
        expect(result).toMatchObject({ status: "completed", counts: { rawFileCount: 0, fetchedPageCount: 4 } });
        expect(pages).toEqual([0, 1, 2, 3]);
        expect(tickets).toEqual(pages.map(n => `document-${n}`));
        expect(writer).not.toHaveBeenCalled();
      }
    });

  it("preserves the physical chain across changed and unchanged multi-page slices", async () => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const slices: HostedClinicalRecordsRunDescriptor["retrievalSlices"] = ["a", "b", "c"].map(id => ({ queryScopeId: id, sliceId: "whole", coverage: "whole-family" as const, queryFingerprint: hash(id), resourceType: "Observation" }));
    const url = (slice: string, page: number) => `https://ehr.example.test/fhir/Observation?q=${slice}&page=${page}`;
    let day = 1;
    const runFor = (d: number) => ({ ...RUN, retrievalSlices: slices, runId: `chain-${d}`, retrievalJobId: `chain-${d}`, generation: d, fetchedAt: `2026-09-0${d}T12:00:00.000Z` });
    const port = createPort({ readRun: async () => ({ status: "ready", run: runFor(day) }), fetchPage: async request => {
      const slice = request.queryScopeId;
      const page = request.cursor ? Number(request.cursor) : 0;
      const pages = slice === "b" ? 3 : 1;
      const next = page < pages - 1 ? String(page + 1) : null;
      // a and c change every day; b changes its last page on day 3 only.
      const resource = lab(`${slice}-${page}`);
      if (slice !== "b" || (day === 3 && page === 2)) {
        resource.valueQuantity.value = day;
        resource.meta.lastUpdated = runFor(day).fetchedAt;
      }
      return { status: "page", body: bundle([resource], next ? url(slice, page + 1) : undefined), nextCursor: next,
        ...(page ? { pageUrlHash: hash(url(slice, page)) } : {}) };
    } });
    for (day = 1; day <= 3; day++) {
      const result = await runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, wake: { ...WAKE, runId: `chain-${day}`, generation: day } });
      await drainClinicalEnrichment();
      const dirs = (await readdir(path.join(vaultRoot, "raw/clinical/fhir", RUN.connectionId))).sort().filter(d => d.startsWith(`chain-${day}-`));
      const manifests = await Promise.all(dirs.map(async d => {
        const m = JSON.parse(await readFile(path.join(vaultRoot, "raw/clinical/fhir", RUN.connectionId, d, "manifest.json"), "utf8"));
        return { d, slice: m.retrievalSlices[0].queryScopeId, index: m.batch.index, previous: m.batch.previous?.manifestPath?.split("/")[4] ?? null };
      }));
      expect(manifests.map(m => m.slice)).toEqual(day === 2 ? ["a", "c"] : ["a", "b", "b", "b", "c"]);
      for (const [index, m] of manifests.entries()) {
        expect(m.index).toBe(index);
        expect(m.previous).toBe(index ? manifests[index - 1]!.d : null);
      }
      expect(result.status).toBe("completed");
    }
  });

  it.each(["interrupted write", "unreadable staged slot"])("resumes publication after its first predecessor commits (%s)", async fault => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    let day = 1;
    let interrupt = false;
    const url = (n: number) => `https://ehr.example.test/fhir/Observation?cursor=${n}`;
    const descriptor = () => ({ ...RUN, generation: day, runId: `commit-replay-${day}`, retrievalJobId: `commit-replay-${day}`,
      fetchedAt: `2026-11-0${day}T12:00:00.000Z` });
    const port = createPort({ readRun: async () => ({ status: "ready", run: descriptor() }), fetchPage: async request => {
      const n = Number(request.cursor ?? 0);
      const resource = lab(`result-${n}`);
      if (n === 2) { resource.valueQuantity.value += day; resource.meta.lastUpdated = descriptor().fetchedAt; }
      return { status: "page", body: bundle([resource], n < 2 ? url(n + 1) : undefined), nextCursor: n < 2 ? String(n + 1) : null,
        ...(n ? { pageUrlHash: hash(url(n)) } : {}) };
    } });
    const slot = path.join(vaultRoot, ".runtime/operations/clinical-records/retrieval-resume", hash(RUN.connectionId), "prefix/1.json");
    const writer: ImportSnapshot = async (snapshot, index) => {
      const result = await importClinicalFhirSnapshot(snapshot, index);
      if (interrupt && index === 0) {
        if (fault === "interrupted write") throw new Error("Interrupted after predecessor publication");
        // Reading a directory as a file produces a system error even for privileged runners.
        await rename(slot, slot + ".saved");
        await mkdir(slot);
      }
      return result;
    };
    const sync = () => runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, importSnapshot: writer,
      wake: { ...WAKE, runId: descriptor().runId, generation: day } });
    await sync();
    day++;
    interrupt = true;
    if (fault === "unreadable staged slot") {
      await expect(sync()).rejects.toMatchObject({ code: "EISDIR" });
      interrupt = false;
      port.fetchPage.mockClear();
      await expect(sync()).rejects.toMatchObject({ code: "EISDIR" });
      expect(port.fetchPage).not.toHaveBeenCalled();
      await rm(slot, { recursive: true });
      await rename(slot + ".saved", slot);
    } else {
      await expect(sync()).rejects.toThrow("Interrupted after predecessor publication");
    }
    interrupt = false;
    port.fetchPage.mockClear();
    expect(await sync()).toMatchObject({ status: "completed", counts: { rawFileCount: 6, supersededCount: 1, skippedExistingCount: 2, fetchedPageCount: 3 } });
    expect(port.fetchPage).not.toHaveBeenCalled();
    const root = "raw/clinical/fhir/" + RUN.connectionId;
    for (const index of [1, 2]) {
      const manifest = JSON.parse(await readFile(path.join(vaultRoot, root, `commit-replay-2-batch-${index}/manifest.json`), "utf8"));
      const previous = root + `/commit-replay-2-batch-${index - 1}/manifest.json`;
      expect(manifest.batch.previous).toMatchObject({ manifestPath: previous, sha256: hash(await readFile(path.join(vaultRoot, previous), "utf8")) });
    }
  });

  it("redelivers a mixed run without reopening a slot now occupied by a later slice", async () => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const slices = createQueryRun(["stable", "corrected"]).retrievalSlices;
    let day = 1;
    const descriptor = () => ({ ...RUN, retrievalSlices: slices, generation: day, runId: `mixed-redelivery-${day}`,
      retrievalJobId: `mixed-redelivery-${day}`, fetchedAt: `2026-11-0${day}T12:00:00.000Z` });
    const port = createPort({ readRun: async () => ({ status: "ready", run: descriptor() }), fetchPage: async request => {
      const resource = lab(request.queryScopeId);
      if (request.queryScopeId === "corrected") {
        resource.meta.lastUpdated = descriptor().fetchedAt;
        resource.valueQuantity.value += day;
      }
      return { status: "page", body: bundle([resource]), nextCursor: null };
    } });
    const sync = () => runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot,
      wake: { ...WAKE, runId: descriptor().runId, generation: day } });
    await sync();
    day++;
    const mixed = await sync();
    expect(mixed).toMatchObject({ status: "completed", counts: { rawFileCount: 2, supersededCount: 1 } });
    const manifestPath = path.join(vaultRoot, "raw/clinical/fhir", RUN.connectionId, "mixed-redelivery-2-batch-0", "manifest.json");
    const bytes = await readFile(manifestPath, "utf8");
    expect(JSON.parse(bytes).retrievalSlices[0].queryScopeId).toBe("corrected");
    // Loss of the proof would force ordinary publication if redelivery reconsidered the first slice.
    await rm(path.join(vaultRoot, ".runtime/operations/clinical-records/repeat-evidence"), { recursive: true });
    port.fetchPage.mockClear();
    expect(await sync()).toEqual(mixed);
    expect(port.fetchPage).not.toHaveBeenCalled();
    expect(await readFile(manifestPath, "utf8")).toBe(bytes);
  });

  // Each case starts with a document fact decided by the Observation. Daily sync reuses an
  // unchanged match; a held conflict or a one-time import publishes, so enrichment plans after
  // the whole retrieval. With documents first, daily sync restores a reused match on the next repeat.
  it.each([
    { conflict: false, documentsFirst: false, daily: true }, { conflict: false, documentsFirst: true, daily: true },
    { conflict: true, documentsFirst: true, daily: true }, { conflict: false, documentsFirst: true, daily: false },
    { conflict: true, documentsFirst: true, daily: false },
  ])("restores a document measurement after Observation withdrawal (%o)", async ({ conflict, documentsFirst, daily }) => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const documentId = "pulse-report";
    const body = bundle([{ resourceType: "DocumentReference", id: documentId, status: "current",
      subject: { reference: "Patient/patient-1" }, meta: { lastUpdated: RUN.fetchedAt }, date: RUN.fetchedAt,
      content: [{ attachment: { contentType: "text/plain", url: "Binary/pulse" } }] }]);
    const measurements = () => listCanonicalEntities(vaultRoot, { family: "event", kinds: ["measurement"], limit: 10 });
    const sync = (generation: number) => {
      const withdrawn = generation >= 3;
      const runId = `overlap-recovery-${generation}`;
      const scopes = [...RUN.requestedScopes, ...documentRun().requestedScopes, ...(daily ? ["offline_access"] : [])];
      const run = { ...RUN, runId, retrievalJobId: runId, generation, fetchedAt: `2026-08-0${generation}T12:00:00.000Z`,
        requestedScopes: scopes, grantedScopes: scopes, retrievalSlices: documentsFirst
          ? [...documentRun().retrievalSlices, ...RUN.retrievalSlices] : [...RUN.retrievalSlices, ...documentRun().retrievalSlices] };
      const port = createPort({ readRun: async () => ({ status: "ready", run }),
        fetchDocument: async () => documentResponse("Resting pulse 76 bpm."),
        fetchPage: async request => request.resourceType === "DocumentReference"
          ? { status: "page", body, nextCursor: null, documents: [{ parentPageSha256: hash(body), resourceType: "DocumentReference",
            resourceId: documentId, attachmentIndex: 0, ticket: "pulse" }] }
          : { status: "page", nextCursor: null, body: bundle([{ resourceType: "Observation", id: "pulse-reading",
            status: withdrawn ? "entered-in-error" : "final", subject: { reference: "Patient/patient-1" },
            meta: { lastUpdated: withdrawn ? "2026-08-03T12:00:00.000Z" : RUN.fetchedAt }, effectiveDateTime: RUN.fetchedAt,
            code: { coding: [{ system: "http://loinc.org", code: "8867-4" }] }, valueQuantity: { value: conflict ? 81 : 76, unit: "bpm", code: "/min", system: "http://unitsofmeasure.org" } }]) } });
      return runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, wake: { ...WAKE, generation, runId } });
    };

    expect((await sync(1)).status).toBe("completed");
    const work = await readNextClinicalEnrichment({ vaultRoot });
    if (work?.status !== "extract") throw new Error("Expected document extraction");
    const empty = { status: "complete" as const, records: [] };
    await persistClinicalEnrichmentProposals({ vaultRoot, jobId: work.jobId, sourceSha256: work.source.sha256, page: 1, totalPages: 1,
      outputs: { labs: empty, history: empty, measurements: { status: "complete", records: [{ dateBasis: "document", dateEvidence: RUN.fetchedAt,
        payload: { kind: "measurement", occurredAt: RUN.fetchedAt, title: "Resting pulse", note: null,
          measurements: [{ metric: "heart-rate", unit: "bpm", value: 76 }] } }] } } });
    await drainClinicalEnrichment();
    expect(await readClinicalEnrichmentStatus({ vaultRoot, jobId: work.jobId })).toMatchObject({
      status: conflict ? "blocked" : "complete", counts: { created: 0, existing: conflict ? 0 : 1, held: conflict ? 1 : 0 } });
    const initial = await storageUsage(".");
    const second = await sync(2);
    const reused = daily && !conflict;
    if (reused) {
      expect(second).toMatchObject({ status: "completed", counts: { rawFileCount: 0 } });
      expect(await readNextClinicalEnrichment({ vaultRoot })).toBeNull();
      expect(await storageUsage(".")).toEqual(initial);
    } else {
      expect(second).toMatchObject({ status: "completed", counts: { rawFileCount: 3 } });
      await drainClinicalEnrichment();
    }
    expect(await measurements()).toMatchObject([{ attributes: { externalRef: { resourceType: "observation", resourceId: "pulse-reading" } } }]);

    expect(await sync(3)).toMatchObject({ status: "completed", counts: { retractedCount: 1 } });
    expect(await measurements()).toEqual([]);
    let generation = 4;
    if (reused && documentsFirst) {
      expect(await readNextClinicalEnrichment({ vaultRoot })).toBeNull();
      expect(await sync(generation++)).toMatchObject({ status: "completed", counts: { rawFileCount: 3 } });
    }
    const repair = await readNextClinicalEnrichment({ vaultRoot });
    expect(repair).toMatchObject({ status: "apply" });
    await drainClinicalEnrichment();
    const restored = await measurements();
    expect(restored).toMatchObject([{ attributes: { externalRef: { resourceType: "document-reference", resourceId: documentId,
      facet: expect.stringMatching(/^document-extraction-/u) }, measurements: [{ metric: "heart-rate", value: 76 }] } }]);
    const before = await storageUsage(".");
    expect(await sync(generation++)).toMatchObject({ status: "completed", counts: { rawFileCount: 0 } });
    expect(await readNextClinicalEnrichment({ vaultRoot })).toBeNull();
    expect(await measurements()).toEqual(restored);
    expect(await storageUsage(".")).toEqual(before);

    await deleteEvent({ vaultRoot, eventId: restored[0]!.entityId });
    expect(await sync(generation)).toMatchObject({ status: "completed", counts: { rawFileCount: 0 } });
    expect(await readNextClinicalEnrichment({ vaultRoot })).toBeNull();
    expect(await measurements()).toEqual([]);
  });

  it("publishes an unchanged document while its earlier enrichment is outstanding", async () => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    for (let index = 0; index < 2; index++) {
      const runId = `pending-enrichment-${index}`;
      const run = { ...documentRun(), runId, retrievalJobId: runId, fetchedAt: `2026-09-0${index + 1}T12:00:00.000Z` };
      const port = createPort({ readRun: async () => ({ status: "ready", run }), fetchPage: async () => documentPage().page,
        fetchDocument: async () => documentResponse("Shared evidence.") });
      const result = await runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, wake: { ...WAKE, runId } });
      expect(result.status).toBe("completed");
      expect(result.counts.rawFileCount).toBeGreaterThan(0);
    }
    expect((await storageUsage(".runtime/operations/clinical-records/enrichment", name => /^[a-f0-9]{64}\.json$/u.test(name))).files).toBe(2);
  });

  it("publishes changed download bytes and unavailable downloads from an otherwise identical page", async () => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    for (let day = 1; day <= 4; day++) {
      const runId = `download-change-${day}`;
      const run = { ...documentRun(), runId, retrievalJobId: runId, fetchedAt: `2026-09-0${day}T12:00:00.000Z` };
      const port = createPort({ readRun: async () => ({ status: "ready", run }), fetchPage: async () => documentPage().page,
        fetchDocument: async () => day === 4 ? { status: "unavailable", retryable: false, errorCode: "document-unavailable" }
          : documentResponse(day <= 2 ? "First synthetic attachment." : "Revised synthetic attachment.") });
      const result = await runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, wake: { ...WAKE, runId } });
      if (day === 2) expect(result.counts.rawFileCount).toBe(0);
      else {
        const raw = path.join(vaultRoot, "raw/clinical/fhir", run.connectionId, runId + "-batch-0");
        const manifest = JSON.parse(await readFile(path.join(raw, "manifest.json"), "utf8"));
        expect(manifest.documentAttachments).toContainEqual(expect.objectContaining(day === 4
          ? { attachmentIndex: 1, status: "unavailable" }
          : { attachmentIndex: 1, status: "downloaded", sha256: hash(day === 3 ? "Revised synthetic attachment." : "First synthetic attachment.") }));
      }
      await drainClinicalEnrichment();
    }
  });

  it("retries an unavailable download on each sync and enriches it when it arrives", async () => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const sync = async (generation: number) => {
      const runId = `r-63-${generation}`;
      const run = { ...documentRun(), runId, retrievalJobId: runId, generation, fetchedAt: `2026-09-0${generation}T12:00:00.000Z` };
      const port = createPort({ readRun: async () => ({ status: "ready", run }), fetchPage: async () => documentPage().page,
        fetchDocument: async () => generation === 3 ? documentResponse("d-63")
          : { status: "unavailable", retryable: false, errorCode: "document-unavailable" } });
      const result = await runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, wake: { ...WAKE, generation, runId } });
      expect(port.fetchDocument).toHaveBeenCalledTimes(1);
      return result;
    };
    expect((await sync(1)).counts.rawFileCount).toBe(3);
    const first = await readNextClinicalEnrichment({ vaultRoot });
    expect(first?.status).toBe("extract");
    await drainClinicalEnrichment();
    expect(await readClinicalEnrichmentStatus({ vaultRoot, jobId: first!.jobId })).toMatchObject({ status: "blocked", counts: { held: 1 } });
    const raw = await storageUsage("raw/clinical");
    expect((await sync(2)).counts.rawFileCount).toBe(0);
    expect(await storageUsage("raw/clinical")).toEqual(raw);
    expect(await readNextClinicalEnrichment({ vaultRoot })).toBeNull();

    expect(await sync(3)).toMatchObject({ status: "completed", counts: { rawFileCount: 4 } });
    const recovered = await readNextClinicalEnrichment({ vaultRoot });
    expect(recovered?.jobId).not.toBe(first!.jobId);
    // The inline attachment already has a cached reading. The recovered download needs its own.
    expect(recovered?.status).toBe("advance");
    expect(await readNextClinicalEnrichment({ vaultRoot })).toMatchObject({ status: "extract", source: { sha256: hash("d-63") } });
    await drainClinicalEnrichment();
    expect(await readClinicalEnrichmentStatus({ vaultRoot, jobId: recovered!.jobId })).toMatchObject({ status: "complete", counts: { held: 0, documents: 2 } });
  });

  it("publishes a shorter slice even when its remaining resource is identical", async () => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const url = "https://ehr.example.test/fhir/Observation?page=second";
    for (const day of [1, 2]) {
      const runId = `shorter-search-${day}`;
      const run = { ...RUN, runId, retrievalJobId: runId, fetchedAt: `2026-09-0${day}T12:00:00.000Z` };
      const port = createPort({ readRun: async () => ({ status: "ready", run }), fetchPage: async request => {
        const next = !request.cursor && day === 1;
        return { status: "page", body: bundle([lab(request.cursor ? "second" : "first")], next ? url : undefined),
          nextCursor: next ? "next" : null, ...(request.cursor ? { pageUrlHash: hash(url) } : {}) };
      } });
      const result = await runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, wake: { ...WAKE, runId } });
      expect(result).toMatchObject({ status: "completed", counts: { rawFileCount: day === 1 ? 4 : 2 } });
    }
  });

  it.each([false, true])("measures repeated partial charts after enrichment drains (one corrected lab=%s)", async corrected => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const samples = [];
    const totals = [];
    for (let day = 0; day < 4; day++) {
      const runId = `repeat-spec-${day}`;
      const fetchedAt = `2026-08-0${day + 1}T12:00:00.000Z`;
      const run = { ...RUN, runId, retrievalJobId: runId, generation: day + 1, fetchedAt,
        evidenceRepresentation: "original-json-v1" as const,
        requestedScopes: [...RUN.requestedScopes, ...documentRun().requestedScopes],
        grantedScopes: [...RUN.grantedScopes, ...documentRun().grantedScopes],
        retrievalSlices: [...documentRun().retrievalSlices, { ...documentRun().retrievalSlices[0]!, queryScopeId: "q-47", queryFingerprint: hash("q-47") }, ...RUN.retrievalSlices] };
      const nextUrl = `https://ehr.example.test/fhir/Observation?page=${day + 2}`;
      const port = createPort({
        readRun: async () => ({ status: "ready", run }),
        fetchDocument: async ({ ticket }) => documentResponse(ticket === "d-47" ? "u-47" : "Synthetic longitudinal document."),
        fetchPage: async request => {
          if (request.resourceType === "DocumentReference") {
            return request.queryScopeId === "q-47" ? documentPage("d-47", "d-47").page : documentPage().page;
          }
          const resource = lab(request.cursor ? "follow-up" : "baseline");
          if (corrected && request.cursor) {
            resource.meta.lastUpdated = fetchedAt;
            resource.valueQuantity.value += day;
          }
          const page = JSON.parse(bundle([resource], request.cursor ? undefined : nextUrl));
          if (request.cursor) page.entry.push({ search: { mode: "outcome" }, resource: {
            resourceType: "OperationOutcome", issue: [{ severity: "warning", code: "incomplete" }] } });
          const body = JSON.stringify({ ...page, id: runId });
          return { status: "page", body, nextCursor: request.cursor ? null : "continuation",
            ...(request.cursor ? { pageUrlHash: hash(nextUrl) } : {}) };
        },
      });
      const result = await runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot,
        wake: { ...WAKE, generation: run.generation, runId } });
      expect(result).toMatchObject({ status: "partial", outcome: { errorCode: "provider-search-incomplete" },
        counts: { fetchedPageCount: 4, fetchedResourceFamilyCount: 2 } });
      await drainClinicalEnrichment(hash("u-47"));
      if (!day) {
        const manifest = path.join(vaultRoot, "raw/clinical/fhir", run.connectionId, runId + "-batch-1/manifest.json");
        expect(await readClinicalEnrichmentStatus({ vaultRoot, jobId: hash(await readFile(manifest, "utf8")) })).toMatchObject({
          status: "blocked", counts: { held: 1 } });
      }
      const enrichment = ".runtime/operations/clinical-records/enrichment";
      const usage = await Promise.all([storageUsage("raw/clinical"), storageUsage("ledger/clinical-change-receipts"),
        storageUsage(enrichment, name => /^[a-f0-9]{64}\.json$/u.test(name)), storageUsage(enrichment + "/extraction-v4")]);
      if (corrected && day === 2) {
        const replay = await runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot,
          wake: { ...WAKE, generation: run.generation, runId } });
        expect(replay.outcome?.errorCode).toBe("provider-search-incomplete");
        expect(await storageUsage("raw/clinical")).toEqual(usage[0]);
        expect(await storageUsage("ledger/clinical-change-receipts")).toEqual(usage[1]);
      }
      samples.push(usage);
      totals.push(await storageUsage("."));
      if (!day) continue;
      expect(usage.slice(2)).toEqual(samples[0]!.slice(2));
      if (corrected) {
        expect(result.counts.supersededCount).toBe(1);
        expect(usage[0]!.files - samples[day - 1]![0]!.files).toBe(4);
        expect(usage[1]!.files - samples[day - 1]![1]!.files).toBe(1);
      } else {
        expect(result.counts.rawFileCount).toBe(0);
        expect(usage).toEqual(samples[0]);
        // The replaceable terminal outcome shrinks when the repeat reports zero new raw files.
        expect(totals[day]!.files).toBe(totals[0]!.files);
        expect(totals[day]!.bytes).toBeLessThanOrEqual(totals[0]!.bytes);
        expect(totals[day]).toEqual(totals[1]);
      }
    }
    console.info("Clinical retention bytes and files", JSON.stringify({ corrected, samples, totals }));
  }, 60_000);

  it.each([true, false])("returns frozen two-source counts through SMART completion and silent Apple ack, Apple first=%s", async appleFirst => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const resource = lab("shared-result");
    const enrollmentId = randomUUID();
    const batchId = randomUUID();
    const bytes = JSON.stringify({ schemaVersion: 1, enrollmentId, batchId, clinicalType: "labResultRecord",
      chart: { sourceBundleHash: "b".repeat(64), fhirBaseUrlHash: RUN.fhirBaseUrlHash, patientIdHash: RUN.patientIdHash },
      records: [{ release: "R4", resourceJson: JSON.stringify(resource) }] });
    const appleWake = { ...WAKE, kind: "clinical-records.apple-batch" as const, enrollmentId, batchId };
    const ack = vi.fn(async () => {});
    const port = { ...createPort({ readRun: async () => ({ status: "ready", run: { ...RUN, evidenceRepresentation: "original-json-v1" } }),
      fetchPage: async () => ({ status: "page", nextCursor: null, body: bundle([resource]) }) }),
      ackAppleBatch: ack, readAppleBatch: async ({ includeBody }: { includeBody: boolean }) => includeBody
        ? { state: "staged" as const, acceptedAt: RUN.fetchedAt, sha256: hash(bytes), body: Buffer.from(bytes).toString("base64") } : { state: "current" as const } };
    const apple = async () => {
      const result = await importAppleClinicalWake(appleWake, port, vaultRoot);
      expect(result.deliveryIntentIds).toBeUndefined();
      expect(result.redactedLogEntries?.length).toBe(0);
      const record = result.postCheckpointRecord;
      if (record?.kind !== "clinical-records.apple-ack" || record.request.outcome.status !== "complete") throw new Error("Expected completed staged ack");
      return record.request.outcome.created;
    };
    if (appleFirst) expect(await apple()).toBe(1);
    // Fail after the canonical write, before the import result advances the checkpoint.
    const crash = vi.fn<ImportSnapshot>(async snapshot => { await importClinicalFhirSnapshot(snapshot); throw new Error("Checkpoint interrupted"); });
    await expect(run(port, crash)).rejects.toThrow("Checkpoint interrupted");
    const result = await run(port, importClinicalFhirSnapshot);
    expect(result.outcome?.counts?.createdCount).toBe(appleFirst ? 0 : 1);
    expect(result.outcome?.counts?.labResultCount).toBe(appleFirst ? 0 : 1);
    // Redelivery after import but before Web ack must reproduce the original outcome.
    expect(await apple()).toBe(appleFirst ? 1 : 0);
    expect(await apple()).toBe(appleFirst ? 1 : 0);
    expect(ack).not.toHaveBeenCalled();
  });

  it.each([false, true])("runs a synthetic cerner-fhir descriptor through read-run, fetch-page, fetch-document and record-outcome (referral gap=%s)", async (referralGap) => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const referralFailure = referralGap ? { status: "unavailable" as const, errorCode: "provider-response-invalid", retryable: false } : null;
    const base = "https://fhir-myrecord.cerner.com/r4/0aB1cD2e-synthetic";
    const slices = ([["procedures", "Procedure"], ["service-requests", "ServiceRequest"],
      ["service-request-referrals", "ServiceRequest"], ["documents", "DocumentReference"]] as const)
      .map(([queryScopeId, resourceType]) => ({ coverage: "whole-family" as const, queryFingerprint: hash(queryScopeId), queryScopeId, resourceType, sliceId: "whole" }));
    const oracleRun: HostedClinicalRecordsRunDescriptor = { ...RUN, sourceSystem: "cerner-fhir", providerDirectoryEntryId: "oracle-0123456789abcdef0123",
      fhirBaseUrlHash: hash(base), retrievalSlices: slices,
      grantedScopes: ["patient/Procedure.read", "patient/ServiceRequest.read", "patient/DocumentReference.read", "patient/Binary.read"],
      requestedScopes: ["patient/Procedure.read", "patient/ServiceRequest.read", "patient/DocumentReference.read", "patient/Binary.read"] };
    const subject = { reference: "Patient/patient-1" };
    const order = (id: string, extra: Record<string, unknown> = {}) => ({ resourceType: "ServiceRequest", id, status: "active", intent: "order",
      meta: { lastUpdated: RUN.fetchedAt }, subject, code: { text: "Synthetic order" }, authoredOn: RUN.fetchedAt, ...extra });
    const next = `${base}/ServiceRequest?patient=patient-1&_count=100&-pageContext=c3ludGhldGlj`;
    const documents = documentPage();
    const fetchPage = vi.fn<HostedRuntimeClinicalRecordsPort["fetchPage"]>(async (request) => {
      switch (request.queryScopeId) {
        case "procedures": // Oracle does not page Procedure; one large page stays within the shared bound.
          return { status: "page", nextCursor: null, body: bundle(Array.from({ length: 587 }, (_, index) => ({ resourceType: "Procedure",
            id: `procedure-${index}`, status: "completed", meta: { lastUpdated: RUN.fetchedAt }, subject, code: { text: "Synthetic procedure" },
            performedDateTime: RUN.fetchedAt }))) };
        case "service-requests": // The same id may recur on a later -pageContext page.
          return request.cursor === null
            ? { status: "page", body: bundle([order("order-1"), order("order-2")], next), nextCursor: "oracle-next" }
            : { status: "page", body: bundle([order("order-2"), order("order-3")]), pageUrlHash: hash(next), nextCursor: null };
        case "service-request-referrals": // Every referral arrives on the first page, beyond the requested _count=100.
          return referralFailure ?? { status: "page", nextCursor: null, body: bundle(Array.from({ length: 150 }, (_, index) =>
            order(`referral-${index}`, { code: { text: "Synthetic therapy referral" },
              category: [{ coding: [{ system: "http://snomed.info/sct", code: "386053000" }] }] }))) };
        default:
          return documents.page;
      }
    });
    const port = createPort({ readRun: async () => ({ status: "ready", run: oracleRun }), fetchPage,
      fetchDocument: async () => documentResponse("downloaded clinical document") });
    const importSnapshot = vi.fn(importClinicalFhirSnapshot);
    const result = await run(port, importSnapshot);
    expect(fetchPage.mock.calls.every(([, options]) => options?.oracleLifetimeSearch)).toBe(true);
    expect(fetchPage.mock.calls.map(([request]) => [request.queryScopeId, request.cursor])).toEqual([
      ["procedures", null], ["service-requests", null], ["service-requests", "oracle-next"], ["service-request-referrals", null], ["documents", null],
    ]);
    expect(port.fetchDocument).toHaveBeenCalledOnce();
    expect(importSnapshot.mock.calls.every(([snapshot]) => snapshot.sourceSystem === "cerner-fhir")).toBe(true);
    const imported = importSnapshot.mock.calls.flatMap(([snapshot]) => snapshot.pages.map((page) => page.queryScopeId));
    expect(new Set(imported)).toEqual(new Set(["procedures", "service-requests", "documents",
      ...(referralGap ? [] : ["service-request-referrals"])]));
    const status = referralGap ? "partial" : "completed";
    expect(result).toMatchObject({ status, counts: { fetchedPageCount: referralGap ? 4 : 5, fetchedResourceFamilyCount: 3 } });
    // A failed referral query is an explicit coverage gap, never a silent omission.
    expect(parseHostedClinicalRecordsRecordOutcomeRequest(result.outcome)).toMatchObject({ status, runId: RUN.runId,
      ...(referralGap ? { errorCode: "provider-response-invalid" } : {}),
      retrievalSlices: slices.map(({ queryScopeId, sliceId }) => ({ queryScopeId, sliceId })) });
    expect(await checkpoint()).toBeNull();
  });

  it("durably admits retained structured records for enrichment before finishing retrieval", async () => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const retained = { resourceType: "Observation", id: "narrative-vital", status: "final",
      subject: { reference: "Patient/patient-1" }, meta: { lastUpdated: RUN.fetchedAt },
      effectiveDateTime: "2020-03-12T12:00:00Z", code: { text: "Narrative vital" }, valueString: "Resting heart rate 73 bpm." };
    const importSnapshot = vi.fn(importClinicalFhirSnapshot);
    const result = await run(createPort({ fetchPage: async () => ({ status: "page", body: bundle([retained, lab("structured")]), nextCursor: null }) }), importSnapshot);
    expect(result).toMatchObject({ status: "completed", counts: { createdCount: 2 } });
    const imported = await importSnapshot.mock.results[0]!.value;
    expect(imported.receipt.identity).toMatchObject({ connectionId: RUN.connectionId, runId: RUN.runId,
      unit: { kind: "retrieval", generation: RUN.generation, batch: 0 } });
    expect(imported.structuredEnrichmentSources).toHaveLength(1);
    expect((await readHostedSystemMailboxState(vaultRoot)).pending).toEqual([expect.objectContaining({
      routeAction: "apply-clinical-enrichment", wake: expect.objectContaining({ jobId: imported.manifestSha256 }),
    })]);
    expect(await readNextClinicalEnrichment({ vaultRoot })).toMatchObject({
      status: "extract", source: { resource: { resourceId: "narrative-vital" } },
    });
    expect(await checkpoint()).toBeNull();
  });

  it.each(["qualitative-range", "source-note", "component-range", "prior-result", "prior-component", "prior-source-note"])("completes a real refresh past a historical %s hold and advances both pages", async (shape) => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const heldResource = { resourceType: "Observation", id: "historical-hold", status: "final", subject: { reference: "Patient/patient-1" },
      meta: { lastUpdated: "2026-07-01T12:00:00.000Z" }, effectiveDateTime: "2026-07-01T11:00:00.000Z",
      code: { text: "Example assessment" }, valueString: "Source finding",
      ...(!shape.endsWith("source-note") ? { category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "laboratory" }] }], referenceRange: [{ low: { value: 2, unit: "ng/mL" } }] } : {}),
    };
    if (shape.includes("component")) {
      Object.assign(heldResource, { valueString: undefined, referenceRange: undefined,
        component: [{ code: { text: "Example assay" }, valueString: "Source finding", referenceRange: [{ low: { value: 2, unit: "ng/mL" } }] }] });
    }
    if (shape.startsWith("prior-")) {
      await importClinicalFhirSnapshot({ ...RUN, vaultRoot, completedRetrievalSlices: [], retrievalJobId: "prior-successful",
        pages: [{ resourceType: "Observation", queryScopeId: "observation", sliceId: "whole",
          content: bundle([{ ...lab(heldResource.id), meta: { lastUpdated: "2026-06-01T12:00:00.000Z" } }]) }] });
    }
    let checks = 0;
    await expect(importClinicalFhirSnapshot({ ...RUN, vaultRoot, completedRetrievalSlices: [], retrievalJobId: "historical-batch", fetchedAt: "2026-07-02T12:00:00.000Z",
      pages: [{ resourceType: "Observation", queryScopeId: "observation", sliceId: "whole", content: bundle([heldResource]) }],
      assertCurrent: async () => { if (++checks === 2) throw new Error("fixture pauses before canonical import"); },
    })).rejects.toThrow("fixture pauses");
    const externalRef = { system: `epic-fhir-${RUN.fhirBaseUrlHash}-${RUN.patientIdHash}`, resourceType: "observation", resourceId: heldResource.id, version: heldResource.meta.lastUpdated };
    await importEventBatch({ vaultRoot, apply: true, decisions: [{ action: "retract", externalRef,
      reason: shape.endsWith("source-note") ? "observation code is not importable" : shape.includes("component") ? "laboratory observation component result is not importable" : "laboratory observation result is not importable",
      evidence: [{ rawRef: `raw/clinical/fhir/${RUN.connectionId}/historical-batch/observation/whole/Observation/page-0001.json`, sourceLabel: "Observation/historical-hold" }],
    }] });
    const held = await findEventByExternalRef({ vaultRoot, ...externalRef, includeDeleted: true });
    const nextUrl = "https://ehr.example.test/fhir/Observation?page=2";
    const fetchPage = vi.fn<HostedRuntimeClinicalRecordsPort["fetchPage"]>()
      .mockResolvedValueOnce({ body: bundle([heldResource, lab("same-page-new")], nextUrl), nextCursor: "next", status: "page" })
      .mockResolvedValueOnce({ body: bundle([lab("later-page-new")]), pageUrlHash: hash(nextUrl), nextCursor: null, status: "page" });
    const result = await run(createPort({ fetchPage }), vi.fn(importClinicalFhirSnapshot));
    expect(result).toMatchObject({ status: "completed", counts: { createdCount: 2, labResultCount: 2, reviewDecisionCount: 1, fetchedPageCount: 2, fetchedResourceFamilyCount: 1 } });
    expect(await checkpoint()).toBeNull();
    expect(await findEventByExternalRef({ vaultRoot, ...externalRef, includeDeleted: true })).toEqual(held);
    for (const resourceId of ["same-page-new", "later-page-new"]) expect(await findEventByExternalRef({ vaultRoot, ...externalRef, version: undefined, resourceId })).not.toBeNull();
  });

  it("imports each page before fetching the next and accumulates counts without claiming complete batch coverage", async () => {
    const nextUrl = "https://ehr.example.test/fhir/Observation?page=2";
    const bodies = [bundle([lab("first")], nextUrl), bundle([lab("second")])];
    const importSnapshot = successfulImport();
    const fetchPage = vi.fn<HostedRuntimeClinicalRecordsPort["fetchPage"]>(async (request) => {
      if (request.cursor === null) return { body: bodies[0]!, nextCursor: "opaque-2", status: "page" };
      expect(importSnapshot).toHaveBeenCalledOnce();
      return { body: bodies[1]!, pageUrlHash: hash(nextUrl), nextCursor: null, status: "page" };
    });
    const port = createPort({ fetchPage });
    const result = await run(port, importSnapshot);
    expect(fetchPage).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor: "opaque-2", generation: 1, queryScopeId: "observation" }), { signal: null });
    expect(importSnapshot).toHaveBeenCalledTimes(2);
    expect(importSnapshot.mock.calls.map(([snapshot]) => snapshot.pages.map((page) => page.content))).toEqual(bodies.map((body) => [body]));
    expect(importSnapshot.mock.calls.every(([snapshot]) => snapshot.completedRetrievalSlices?.length === 0)).toBe(true);
    expect(importSnapshot.mock.calls[1]?.[0].batch).toMatchObject({ index: 1, previous: { sha256: HASH } });
    expect(result).toMatchObject({ status: "completed", counts: { createdCount: 2, rawFileCount: 4, fetchedPageCount: 2, fetchedResourceFamilyCount: 1 } });
    expect(port.recordOutcome).not.toHaveBeenCalled();
  });

  it("saves actual canonical lab evidence before a later page fails", async () => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const nextUrl = "https://ehr.example.test/fhir/Observation?page=2";
    const fetchPage = vi.fn<HostedRuntimeClinicalRecordsPort["fetchPage"]>()
      .mockResolvedValueOnce({ body: bundle([lab("saved-a1c")], nextUrl), nextCursor: "cursor-2", status: "page" })
      .mockResolvedValueOnce({ status: "unavailable", errorCode: "provider_denied", retryable: false });
    const importSnapshot = vi.fn(importClinicalFhirSnapshot);
    const result = await run(createPort({ fetchPage, readRun: async () => ({ status: "ready", run: { ...RUN, retrievalProtocol: "query-slices-receipts-v3" } }) }), importSnapshot);
    expect(result.outcome?.hasChangeReceipt).toBe(true);
    expect(result.outcome?.retrievalProtocol).toBe("query-slices-receipts-v3");
    expect(result).toMatchObject({ status: "partial", counts: { createdCount: 1, labResultCount: 1, fetchedResourceFamilyCount: 0 }, outcome: { errorCode: "provider_denied" } });
    const imported = await importSnapshot.mock.results[0]!.value;
    const manifest = JSON.parse(await readFile(path.join(vaultRoot, imported.manifestPath), "utf8"));
    expect(manifest.retrievalProtocol).toBe("query-slices-receipts-v3");
    expect(manifest.completedRetrievalSlices).toEqual([]);
    expect(manifest.resourceFiles).toHaveLength(1);
    expect(manifest.resourceFiles[0].count).toBe(1);
    const rawPage = await readFile(path.join(path.dirname(path.join(vaultRoot, imported.manifestPath)), manifest.resourceFiles[0].relativePath), "utf8");
    expect(rawPage).toContain("saved-a1c");
  });

  it.each(["warning", "error", "fatal"])("reports provider %s outcomes as incomplete", async (severity) => {
    const result = await run(createPort({ fetchPage: async () => ({ status: "page", nextCursor: null,
      body: bundle([{ resourceType: "OperationOutcome", issue: [{ severity, code: "incomplete" }] }]),
    }) }), successfulImport());
    expect(result).toMatchObject({ status: "partial", outcome: { errorCode: "provider-search-incomplete" } });
  });

  it.each(["4101", "4119"])("finishes retrieval with expected Epic patient notice %s", async (code) => {
    const result = await run(createPort({ fetchPage: async () => ({ status: "page", nextCursor: null,
      body: bundle([lab("notice-lab"), { resourceType: "OperationOutcome", issue: [{
        severity: "warning", code: "processing", details: { coding: [{
          system: "urn:oid:1.2.840.114350.1.13.999.2.7.2.657369", code,
        }] },
      }] }]),
    }) }), successfulImport());
    expect(result).toMatchObject({ status: "completed", counts: { createdCount: 1 } });
    expect(result.outcome).not.toHaveProperty("errorCode");
  });

  it("retains committed same-resource query slices across preemption without replaying imports", async () => {
    const queryRun = createQueryRun(["labs", "vitals"]);
    const port = createPort({ readRun: async () => ({ status: "ready", run: queryRun }) });
    let shouldYield = false;
    const importSnapshot = successfulImport(async () => { shouldYield = true; });
    await expect(run(port, importSnapshot, () => shouldYield)).resolves.toMatchObject({ status: "yielded", outcome: null });
    expect(await checkpoint()).toMatchObject({ checkpoint: { batchIndex: 1, pages: [], importedCounts: { createdCount: 1 }, currentResourceIndex: 1 } });
    const completed = await run(port, importSnapshot);
    expect(importSnapshot).toHaveBeenCalledTimes(2);
    expect(importSnapshot.mock.calls.map(([snapshot]) => snapshot.pages[0]?.queryScopeId)).toEqual(["labs", "vitals"]);
    expect(completed).toMatchObject({ status: "completed", counts: { createdCount: 2, fetchedResourceFamilyCount: 1 } });
    expect(await checkpoint()).toBeNull();
  });

  it("completes the maximum query plan with bounded page imports", async () => {
    const scopes = Array.from({ length: CLINICAL_FHIR_MAX_RETRIEVAL_SLICES }, (_, index) => `observation-${index}`);
    const queryRun = createQueryRun(scopes);
    const importSnapshot = successfulImport();
    const result = await run(createPort({ readRun: async () => ({ status: "ready", run: queryRun }) }), importSnapshot);
    expect(importSnapshot).toHaveBeenCalledTimes(scopes.length);
    expect(result).toMatchObject({ status: "completed", counts: { fetchedPageCount: scopes.length, fetchedResourceFamilyCount: 1 } });
  });

  it("retains the active slice on authorization loss and does not attempt remaining queries", async () => {
    const queryRun = createQueryRun(["labs", "vitals", "unattempted"]);
    const port = createPort({ readRun: async () => ({ status: "ready", run: queryRun }),
      fetchPage: vi.fn<HostedRuntimeClinicalRecordsPort["fetchPage"]>()
        .mockResolvedValueOnce({ status: "page", body: bundle([lab("saved")]), nextCursor: "next" })
        .mockResolvedValueOnce({ status: "unavailable", retryable: false, errorCode: HOSTED_CLINICAL_RECORDS_AUTHORIZATION_REQUIRED_ERROR_CODE }),
    });
    const result = await run(port, successfulImport());
    expect(port.fetchPage).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: "partial", counts: { createdCount: 1, fetchedResourceFamilyCount: 0 }, outcome: { errorCode: "authorization-required" } });
    expect(port.recordOutcome).not.toHaveBeenCalled();
  });

  it("preserves committed counts when a later import rejects", async () => {
    const importSnapshot = successfulImport();
    importSnapshot.mockImplementationOnce(async (snapshot) => importResult(snapshot));
    importSnapshot.mockRejectedValueOnce(Object.assign(new Error("safe semantic rejection"), { code: "CLINICAL_FHIR_SNAPSHOT_REJECTED" }));
    const port = createPort({ fetchPage: pageSequence([bundle([lab("saved")]), bundle([lab("rejected")])]) });
    const result = await run(port, importSnapshot);
    expect(result).toMatchObject({ status: "partial", counts: { createdCount: 1 }, outcome: { errorCode: "snapshot_rejected" } });
    expect(await checkpoint()).toBeNull();
  });

  it("terminalizes an initial deterministic import rejection without claiming saved records", async () => {
    const importSnapshot = successfulImport();
    importSnapshot.mockRejectedValueOnce(Object.assign(new Error("safe semantic rejection"), { code: "CLINICAL_FHIR_SNAPSHOT_REJECTED" }));
    const result = await run(createPort(), importSnapshot);
    expect(result).toMatchObject({ status: "failed", counts: { createdCount: 0, rawFileCount: 0 }, outcome: { errorCode: "snapshot_rejected" } });
    expect(await checkpoint()).toBeNull();
  });

  it.each(["readRun", "fetchPage"] as const)("retries transient %s misses without terminal outcomes", async (operation) => {
    const unavailable = { status: "unavailable" as const, errorCode: "temporarily_unavailable", retryable: true };
    const port = createPort(operation === "readRun" ? { readRun: async () => unavailable } : { fetchPage: async () => unavailable });
    const importSnapshot = successfulImport();
    await expect(run(port, importSnapshot)).rejects.toMatchObject({ code: operation === "readRun" ? "CLINICAL_RECORDS_RUN_RETRYABLE" : "CLINICAL_RECORDS_PAGE_RETRYABLE" });
    expect(importSnapshot).not.toHaveBeenCalled();
    expect(port.recordOutcome).not.toHaveBeenCalled();
  });

  it("retries a later page without importing the committed page twice", async () => {
    const port = createPort({ fetchPage: vi.fn<HostedRuntimeClinicalRecordsPort["fetchPage"]>()
      .mockResolvedValueOnce({ status: "page", body: bundle([lab("first")]), nextCursor: "next" })
      .mockResolvedValueOnce({ status: "unavailable", errorCode: "temporarily_unavailable", retryable: true })
      .mockResolvedValueOnce({ status: "page", body: bundle([lab("second")]), nextCursor: null }) });
    const importSnapshot = successfulImport();
    await expect(run(port, importSnapshot)).rejects.toMatchObject({ code: "CLINICAL_RECORDS_PAGE_RETRYABLE" });
    expect(await checkpoint()).toMatchObject({ checkpoint: { importedCounts: { createdCount: 1 }, cursor: "next", pages: [] } });
    expect(await run(port, importSnapshot)).toMatchObject({ status: "completed", counts: { createdCount: 2, fetchedPageCount: 2 } });
    expect(importSnapshot).toHaveBeenCalledTimes(2);
    expect(port.fetchPage).toHaveBeenNthCalledWith(3, expect.objectContaining({ cursor: "next" }), { signal: null });
  });

  it.each(["cursor", "page-url"])("detects a %s cycle while preserving earlier imports", async (cycle) => {
    let fetchedPages = 0;
    const fetchPage = vi.fn<HostedRuntimeClinicalRecordsPort["fetchPage"]>(async () => ({
      body: bundle([]), nextCursor: cycle === "cursor" ? "repeated" : `cursor-${++fetchedPages}`,
      ...(cycle === "page-url" ? { pageUrlHash: HASH } : {}), status: "page",
    }));
    const result = await run(createPort({ fetchPage }), successfulImport());
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: "partial", outcome: { errorCode: "cursor_cycle" }, counts: { createdCount: cycle === "cursor" ? 2 : 1 } });
  });

  it.each([
    { body: "not-json", code: "invalid_fhir_page" },
    { body: "漢".repeat(Math.floor(CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES / 3) + 1), code: "page_size_exceeded" },
    { body: bundle(Array.from({ length: CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE + 1 }, () => ({ resourceType: "Observation" }))), code: "page_resource_limit_exceeded" },
  ])("keeps earlier page evidence when a later page violates $code", async ({ body, code }) => {
    const importSnapshot = successfulImport();
    const result = await run(createPort({ fetchPage: pageSequence([bundle([lab("retained")]), body]) }), importSnapshot);
    expect(importSnapshot).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: "partial", counts: { createdCount: 1 }, outcome: { errorCode: code } });
  });

  it.each(["cursor_cycle", "page_size_exceeded", "family_unavailable"])("retains an unpublished prefix across %s", async code => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    let day = 1;
    const url = (n: number) => `https://ehr.example.test/fhir/Observation?page=${n}`;
    const descriptor = () => ({ ...RUN, runId: `partial-lookahead-${day}`, retrievalJobId: `partial-lookahead-${day}`,
      fetchedAt: `2026-11-0${day}T12:00:00.000Z` });
    const port = createPort({ readRun: async () => ({ status: "ready", run: descriptor() }), fetchPage: async request => {
      const n = Number(request.cursor ?? 0);
      if (day === 2 && n === 2) {
        if (code === "family_unavailable") return { status: "unavailable", errorCode: code, retryable: false };
        if (code === "page_size_exceeded") return { status: "page", body: "漢".repeat(Math.floor(CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES / 3) + 1), nextCursor: null };
      }
      return { status: "page", body: bundle([lab(`row-${n}`)], n < 2 ? url(n + 1) : undefined),
        nextCursor: n < 2 ? String(day === 2 && code === "cursor_cycle" ? 1 : n + 1) : null, ...(n ? { pageUrlHash: hash(url(n)) } : {}) };
    } });
    const sync = () => runHostedClinicalRecordsSyncWakeLane({ vaultRoot, clinicalRecordsPort: port, wake: { ...WAKE, runId: descriptor().runId } });
    expect((await sync()).status).toBe("completed");
    day++;
    expect(await sync()).toMatchObject({ status: "partial", outcome: { errorCode: code }, counts: { rawFileCount: 0, skippedExistingCount: 2 } });
  });

  it("elides a multi-page search beyond checkpoint byte and resource limits", async () => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const entry = { search: { mode: "outcome" }, resource: { resourceType: "OperationOutcome",
      issue: [{ severity: "information", code: "informational", diagnostics: "x".repeat(6600) }] } };
    const url = (page: number) => `https://ehr.example.test/fhir/Observation?page=${page}`;
    for (let sync = 1; sync <= 2; sync++) {
      const runId = `large-repeat-${sync}`;
      const descriptor = { ...RUN, runId, retrievalJobId: runId, fetchedAt: `2026-10-0${sync}T12:00:00.000Z` };
      let totalBytes = 0;
      let interrupt = sync === 2;
      const port = createPort({ readRun: async () => ({ status: "ready", run: descriptor }), fetchPage: async request => {
        const page = Number(request.cursor ?? "0");
        if (page === 4 && interrupt) return { status: "unavailable", retryable: true, errorCode: "temporarily-unavailable" };
        const nextCursor = page < 8 ? String(page + 1) : null;
        const body = JSON.stringify({ resourceType: "Bundle", type: "searchset", id: `s${sync}-p${page}`,
          link: nextCursor ? [{ relation: "next", url: url(page + 1) }] : [], entry: Array.from({ length: 600 }, () => entry) });
        totalBytes += Buffer.byteLength(body);
        return { status: "page", body, nextCursor, ...(page ? { pageUrlHash: hash(url(page)) } : {}) };
      } });
      if (interrupt) {
        await expect(runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, wake: { ...WAKE, runId } }))
          .rejects.toMatchObject({ code: "CLINICAL_RECORDS_PAGE_RETRYABLE" });
        interrupt = false;
      }
      const result = await runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, vaultRoot, wake: { ...WAKE, runId } });
      expect(result).toMatchObject({ status: "completed", counts: { fetchedPageCount: 9, rawFileCount: sync === 1 ? 18 : 0 } });
      expect(totalBytes).toBeGreaterThan(32 * 1024 * 1024);
    }
  }, 120_000);

  it("imports more than 32 MiB and 5,000 resources across bounded pages and resumes midway", async () => {
    const pages = Array.from({ length: 9 }, (_, index) => JSON.stringify({
      resourceType: "Bundle", page: index, padding: "x".repeat(4 * 1024 * 1024),
      entry: Array.from({ length: 600 }, (_, resource) => ({ resource: { resourceType: "Observation", id: `observation-${index}-${resource}` } })),
    }));
    expect(pages.reduce((bytes, page) => bytes + Buffer.byteLength(page), 0)).toBeGreaterThan(32 * 1024 * 1024);
    expect(pages.every((page) => Buffer.byteLength(page) < CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES)).toBe(true);
    const port = createPort({ fetchPage: pageSequence(pages) });
    const importSnapshot = successfulImport();
    await expect(run(port, importSnapshot, () => importSnapshot.mock.calls.length === 4)).resolves.toMatchObject({ status: "yielded", outcome: null });
    expect(await checkpoint()).toMatchObject({ checkpoint: { batchIndex: 4, pages: [], importedCounts: { createdCount: 4 } } });
    const result = await run(port, importSnapshot);
    expect(port.fetchPage).toHaveBeenCalledTimes(9);
    expect(importSnapshot.mock.calls.map(([snapshot]) => snapshot.pages.map((page) => hash(page.content)))).toEqual(pages.map((page) => [hash(page)]));
    expect(result).toMatchObject({ status: "completed", counts: { fetchedPageCount: 9, createdCount: 9 } });
  }, 30_000);

  it.each(["connection-inactive", "run-generation-stale"])("denies stale %s authority at the vault write boundary", async (errorCode) => {
    const port = createPort({ readRun: vi.fn<HostedRuntimeClinicalRecordsPort["readRun"]>()
      .mockResolvedValueOnce({ status: "ready", run: RUN })
      .mockResolvedValueOnce({ status: "unavailable", retryable: false, errorCode }) });
    let writes = 0;
    const importSnapshot = successfulImport(async (snapshot) => { await snapshot.assertCurrent?.(); writes += 1; });
    expect(await run(port, importSnapshot)).toMatchObject({ status: "unavailable", outcome: null });
    expect(writes).toBe(0);
    expect(await checkpoint()).toBeNull();
  });

  it("rejects a run descriptor that does not match the mailbox generation", async () => {
    const port = createPort({ readRun: async () => ({ status: "ready", run: { ...RUN, generation: 2 } }) });
    await expect(run(port, successfulImport())).rejects.toMatchObject({ code: "CLINICAL_RECORDS_RUN_POINTER_MISMATCH" });
    expect(port.fetchPage).not.toHaveBeenCalled();
  });

  it("consumes unavailable terminal pointers without fetching or rewriting outcomes", async () => {
    const port = createPort({ readRun: async () => ({ status: "unavailable", errorCode: "authorization-required", retryable: false }) });
    expect(await run(port, successfulImport())).toMatchObject({ status: "unavailable", outcome: null });
    expect(port.fetchPage).not.toHaveBeenCalled();
    expect(port.recordOutcome).not.toHaveBeenCalled();
  });

  it("preempts before reading without consuming the mailbox work", async () => {
    const port = createPort();
    await expect(run(port, successfulImport(), () => true)).resolves.toMatchObject({ status: "yielded", outcome: null });
    expect(port.readRun).not.toHaveBeenCalled();
  });

  it.each(["read", "import"])("aborts an in-flight %s when foreground work arrives", async (stage) => {
    let shouldYield = false;
    const blocked = vi.fn(async (signal: AbortSignal | null | undefined) => await new Promise<never>((_resolve, reject) => {
      if (!signal) return reject(new Error("Expected cancellation signal"));
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const port = createPort(stage === "read" ? { readRun: async (_request, options) => blocked(options?.signal) } : {});
    const importSnapshot = stage === "import" ? vi.fn<ImportSnapshot>(async (snapshot) => blocked(snapshot.signal)) : successfulImport();
    const pending = run(port, importSnapshot, () => shouldYield);
    await vi.waitFor(() => expect(blocked).toHaveBeenCalledOnce());
    shouldYield = true;
    await expect(pending).resolves.toMatchObject({ status: "yielded", outcome: null });
    expect(port.recordOutcome).not.toHaveBeenCalled();
  });

  it("retains a committed final batch if cancellation arrives at commit completion", async () => {
    const controller = new AbortController();
    const port = createPort();
    const importSnapshot = successfulImport(async () => { controller.abort(new DOMException("Foreground work arrived", "AbortError")); });
    await expect(runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, importSnapshot, signal: controller.signal, vaultRoot, wake: WAKE })).resolves.toMatchObject({ status: "yielded", outcome: null });
    expect(await checkpoint()).toMatchObject({ checkpoint: { pages: [], importedCounts: { createdCount: 1 }, batchIndex: 1 } });
    expect(await run(port, importSnapshot)).toMatchObject({ status: "completed", counts: { createdCount: 1 } });
    expect(port.fetchPage).toHaveBeenCalledOnce();
    expect(importSnapshot).toHaveBeenCalledOnce();
  });

  it("downloads ticketed and inline documents into the import owner with original bytes", async () => {
    const fixture = documentPage();
    const port = createPort({ readRun: async () => ({ status: "ready", run: documentRun() }),
      fetchPage: async () => fixture.page,
      fetchDocument: async () => documentResponse("downloaded clinical document"),
    });
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const importSnapshot = vi.fn(importClinicalFhirSnapshot);
    expect(await run(port, importSnapshot)).toMatchObject({ status: "completed" });
    expect(port.fetchDocument).toHaveBeenCalledOnce();
    expect(port.fetchDocument).toHaveBeenCalledWith({ generation: 1, runId: RUN.runId, ticket: "opaque-document-ticket" }, { signal: null });
    const snapshot = importSnapshot.mock.calls[0]![0];
    expect(snapshot.attachments?.map((attachment) => Buffer.from(attachment.contentBase64, "base64").toString()).sort()).toEqual(["downloaded clinical document", "inline clinical document"]);
    expect(snapshot.documentAttachments).toEqual(expect.arrayContaining([
      expect.objectContaining({ resourceId: "document-1", attachmentIndex: 0, status: "downloaded", parentPageSha256: hash(fixture.page.body) }),
      expect.objectContaining({ resourceId: "document-1", attachmentIndex: 1, status: "downloaded", parentPageSha256: hash(fixture.page.body) }),
    ]));
  });

  it("persists downloaded and inline document bodies as immutable vault evidence", async () => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const fixture = documentPage();
    const importSnapshot = vi.fn(importClinicalFhirSnapshot);
    const port = createPort({ readRun: async () => ({ status: "ready", run: documentRun() }), fetchPage: async () => fixture.page,
      fetchDocument: async () => documentResponse("downloaded clinical document"),
    });
    const result = await run(port, importSnapshot);
    expect(result).toMatchObject({ status: "completed", counts: { createdCount: 1 } });
    const imported = await importSnapshot.mock.results[0]!.value;
    const directory = path.dirname(path.join(vaultRoot, imported.manifestPath));
    const stored = await Promise.all(["inline clinical document", "downloaded clinical document"].map(async (content) =>
      readFile(path.join(directory, "attachments", `${hash(content)}.bin`), "utf8")));
    expect(stored).toEqual(["inline clinical document", "downloaded clinical document"]);
    const state = await readHostedSystemMailboxState(vaultRoot);
    expect(state.pending).toEqual([expect.objectContaining({
      routeAction: "apply-clinical-enrichment",
      wake: expect.objectContaining({ kind: "clinical-records.enrichment-requested", jobId: imported.manifestSha256 }),
    })]);
    expect(await readNextClinicalEnrichment({ vaultRoot })).toMatchObject({
      status: "extract", jobId: imported.manifestSha256, page: 1,
    });
  });

  it("retains an active staged page when authorization expires while downloading documents", async () => {
    const fixture = documentPage();
    let authorized = true;
    const port = createPort({ readRun: async () => authorized
      ? { status: "ready", run: documentRun() }
      : { status: "unavailable", errorCode: "authorization-required", retryable: false },
      fetchPage: async () => ({ ...fixture.page, nextCursor: "next-page" }),
      fetchDocument: async () => ({ status: "unavailable", errorCode: "temporarily_unavailable", retryable: true }),
    });
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const importSnapshot = vi.fn(importClinicalFhirSnapshot);
    await expect(run(port, importSnapshot)).rejects.toMatchObject({ code: "CLINICAL_RECORDS_DOCUMENT_RETRYABLE" });
    expect(importSnapshot).not.toHaveBeenCalled();
    expect(await checkpoint()).toMatchObject({ checkpoint: {
      pages: [{ content: fixture.page.body }],
      pendingDocuments: [{ ticket: "opaque-document-ticket" }],
      attachments: [{ contentBase64: Buffer.from("inline clinical document").toString("base64") }],
    } });
    authorized = false;
    const result = await run(port, importSnapshot);
    expect(result).toMatchObject({ status: "partial", counts: { createdCount: 1, labResultCount: 0, fetchedResourceFamilyCount: 0 }, outcome: { errorCode: "authorization-required" } });
    expect(importSnapshot).toHaveBeenCalledOnce();
    expect(importSnapshot.mock.calls[0]?.[0].pages.map((page) => page.content)).toEqual([fixture.page.body]);
    expect(importSnapshot.mock.calls[0]?.[0].attachments).toHaveLength(1);
    expect(importSnapshot.mock.calls[0]?.[0].documentAttachments).toEqual(expect.arrayContaining([
      expect.objectContaining({ resourceId: "document-1", attachmentIndex: 0, status: "downloaded" }),
      expect.objectContaining({ resourceId: "document-1", attachmentIndex: 1, status: "unavailable" }),
    ]));
    const imported = await importSnapshot.mock.results[0]!.value;
    const rawRoot = path.posix.dirname(imported.manifestPath);
    const rawPage = `${rawRoot}/documents/whole/DocumentReference/page-0001.json`;
    expect(await readFile(path.join(vaultRoot, rawPage), "utf8")).toBe(fixture.page.body);
    expect(await readFile(path.join(vaultRoot, rawRoot, "attachments", `${hash("inline clinical document")}.bin`), "utf8")).toBe("inline clinical document");
    // The canonical result is source metadata, not a prematurely complete document body.
    expect(await findEventByExternalRef({
      vaultRoot, system: `epic-fhir-${RUN.fhirBaseUrlHash}-${RUN.patientIdHash}`,
      resourceType: "document-reference", resourceId: "document-1",
    })).toMatchObject({
      kind: "note", source: "import", noteType: "clinical-document-receipt",
      note: "FHIR DocumentReference source document.\nSource status: current.\nAttachment count: 2.",
      evidence: [{ rawRef: rawPage, sourceLabel: "DocumentReference/document-1" }],
    });
    expect(await readNextClinicalEnrichment({ vaultRoot })).toMatchObject({ status: "extract" });
    expect(port.fetchPage).toHaveBeenCalledOnce();
    expect(port.fetchDocument).toHaveBeenCalledOnce();
    expect(await checkpoint()).toBeNull();
  });

  it("resumes transient document failures without refetching the page or losing inline bytes", async () => {
    const fixture = documentPage();
    const port = createPort({ readRun: async () => ({ status: "ready", run: documentRun() }), fetchPage: async () => fixture.page,
      fetchDocument: vi.fn<NonNullable<HostedRuntimeClinicalRecordsPort["fetchDocument"]>>()
        .mockResolvedValueOnce({ status: "unavailable", errorCode: "temporarily_unavailable", retryable: true })
        .mockResolvedValueOnce(documentResponse("downloaded clinical document")),
    });
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const importSnapshot = vi.fn(importClinicalFhirSnapshot);
    await expect(run(port, importSnapshot)).rejects.toMatchObject({ code: "CLINICAL_RECORDS_DOCUMENT_RETRYABLE" });
    expect(importSnapshot).not.toHaveBeenCalled();
    expect(await checkpoint()).toMatchObject({ checkpoint: { pages: [{ content: fixture.page.body }], pendingDocuments: [{ ticket: "opaque-document-ticket" }], attachments: [{ contentBase64: Buffer.from("inline clinical document").toString("base64") }] } });
    expect(await run(port, importSnapshot)).toMatchObject({ status: "completed" });
    expect(port.fetchPage).toHaveBeenCalledOnce();
    expect(importSnapshot.mock.calls[0]?.[0].attachments).toHaveLength(2);
  });

  it("does not download accepted document bytes twice after preemption", async () => {
    const fixture = documentPage();
    let shouldYield = false;
    const port = createPort({ readRun: async () => ({ status: "ready", run: documentRun() }), fetchPage: async () => fixture.page,
      fetchDocument: async () => { shouldYield = true; return documentResponse("downloaded clinical document"); },
    });
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const importSnapshot = vi.fn(importClinicalFhirSnapshot);
    await expect(run(port, importSnapshot, () => shouldYield)).resolves.toMatchObject({ status: "yielded", outcome: null });
    expect(await checkpoint()).toMatchObject({ checkpoint: { pendingDocuments: [], attachments: expect.any(Array) } });
    expect(importSnapshot).not.toHaveBeenCalled();
    expect(await run(port, importSnapshot)).toMatchObject({ status: "completed" });
    expect(port.fetchPage).toHaveBeenCalledOnce();
    expect(port.fetchDocument).toHaveBeenCalledOnce();
    expect(importSnapshot.mock.calls[0]?.[0].attachments).toHaveLength(2);
  });

  it("rejects altered download bytes before they reach canonical import", async () => {
    const port = createPort({ readRun: async () => ({ status: "ready", run: documentRun() }), fetchPage: async () => documentPage().page,
      fetchDocument: async () => ({ ...documentResponse("downloaded clinical document"), sha256: HASH }),
    });
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const importSnapshot = vi.fn(importClinicalFhirSnapshot);
    await expect(run(port, importSnapshot)).rejects.toMatchObject({ code: "CLINICAL_RECORDS_DOCUMENT_INTEGRITY" });
    expect(importSnapshot).not.toHaveBeenCalled();
    expect((await checkpoint())?.checkpoint.pendingDocuments).toHaveLength(1);
  });

  it("preserves missing document tickets as unavailable evidence instead of silently omitting them", async () => {
    const fixture = documentPage();
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const importSnapshot = vi.fn(importClinicalFhirSnapshot);
    const port = createPort({ readRun: async () => ({ status: "ready", run: documentRun() }), fetchPage: async () => ({ ...fixture.page, documents: [] }) });
    await run(port, importSnapshot);
    expect(port.fetchDocument).not.toHaveBeenCalled();
    expect(importSnapshot.mock.calls[0]?.[0].documentAttachments).toContainEqual(expect.objectContaining({ attachmentIndex: 1, status: "unavailable", errorCode: "document_unavailable" }));
  });

  it("keeps raw FHIR and the clinical importer out of the static mailbox path", async () => {
    const [events, importer, maintenance] = await Promise.all([
      readFile(new URL("../src/hosted-runtime/events.ts", import.meta.url), "utf8"),
      readFile(new URL("../../importers/src/index.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/hosted-runtime/clinical-records-maintenance-import.ts", import.meta.url), "utf8"),
    ]);
    expect(events).not.toContain("@murphai/vault-usecases/clinical-records");
    expect(events).not.toContain("@murphai/importers/clinical-records");
    expect(importer).not.toContain('export * from "./clinical-records/index.js"');
    expect(maintenance).toContain('import("./clinical-records-maintenance.ts")');
  });

  it("pauses between clinical document fetches while foreground admission is open without aborting the run", async () => {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const body = bundle([
      { resourceType: "DocumentReference", id: "doc-1", status: "current", meta: { lastUpdated: RUN.fetchedAt }, subject: { reference: "Patient/patient-1" }, date: RUN.fetchedAt, content: [{ attachment: { contentType: "text/plain", url: "Binary/doc-1" } }] },
      { resourceType: "DocumentReference", id: "doc-2", status: "current", meta: { lastUpdated: RUN.fetchedAt }, subject: { reference: "Patient/patient-1" }, date: RUN.fetchedAt, content: [{ attachment: { contentType: "text/plain", url: "Binary/doc-2" } }] },
    ]);
    const page = {
      status: "page" as const,
      body,
      nextCursor: null,
      documents: [
        { parentPageSha256: hash(body), resourceType: "DocumentReference" as const, resourceId: "doc-1", attachmentIndex: 0, ticket: "ticket-1" },
        { parentPageSha256: hash(body), resourceType: "DocumentReference" as const, resourceId: "doc-2", attachmentIndex: 0, ticket: "ticket-2" },
      ],
    };
    let admittingForeground = false;
    const fetchedTickets: string[] = [];
    const fetchDocument = vi.fn<NonNullable<HostedRuntimeClinicalRecordsPort["fetchDocument"]>>(async (request) => {
      fetchedTickets.push(request.ticket);
      if (request.ticket === "ticket-1") {
        admittingForeground = true;
      }
      return documentResponse(`document:${request.ticket}`);
    });
    const port = createPort({
      readRun: async () => ({ status: "ready", run: documentRun() }),
      fetchPage: async () => page,
      fetchDocument,
    });

    const syncPromise = runHostedClinicalRecordsSyncWakeLane({
      clinicalRecordsPort: port,
      importSnapshot: vi.fn(importClinicalFhirSnapshot),
      shouldYieldForegroundAdmission: () => admittingForeground,
      vaultRoot,
      wake: WAKE,
    });
    await vi.waitFor(() => expect(fetchedTickets).toEqual(["ticket-1"]));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fetchedTickets).toEqual(["ticket-1"]);

    admittingForeground = false;
    const result = await syncPromise;
    expect(fetchedTickets).toEqual(["ticket-1", "ticket-2"]);
    expect(result.status).toBe("completed");
  });
});

async function drainClinicalEnrichment(blockedDigest?: string) {
  for (;;) {
    const unit = await readNextClinicalEnrichment({ vaultRoot });
    if (!unit) break;
    if (unit.status === "extract") {
      const empty = { status: "complete" as const, records: [] };
      await persistClinicalEnrichmentProposals({ vaultRoot, jobId: unit.jobId, page: 1, totalPages: 1,
        sourceSha256: unit.source.sha256, outputs: { history: unit.source.sha256 === blockedDigest
          ? { status: "blocked", reason: "u-47", records: [] } : empty, measurements: empty, labs: empty } });
    } else if (unit.status === "apply") await applyClinicalEnrichmentProposals({ vaultRoot, jobId: unit.jobId });
    else expect(unit.status).toBe("advance");
  }
}

async function storageUsage(relativePath: string, include = (_name: string) => true) {
  const root = path.join(vaultRoot, relativePath);
  const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile() && include(entry.name));
  const sizes = await Promise.all(files.map(entry => stat(path.join(entry.parentPath, entry.name))));
  return { files: files.length, bytes: sizes.reduce((sum, info) => sum + info.size, 0) };
}

function run(port: HostedRuntimeClinicalRecordsPort, importSnapshot: ImportSnapshot, shouldYieldClinicalRecords?: () => boolean) {
  return runHostedClinicalRecordsSyncWakeLane({ clinicalRecordsPort: port, importSnapshot, shouldYieldClinicalRecords, vaultRoot, wake: WAKE });
}
function checkpoint() { return readClinicalFhirRetrievalCheckpointForRun({ identity: WAKE, vaultRoot }); }
function successfulImport(before?: (input: Parameters<ImportSnapshot>[0]) => Promise<void>) {
  return vi.fn<ImportSnapshot>(async (snapshot) => { await before?.(snapshot); return importResult(snapshot); });
}
function importResult(snapshot: Parameters<ImportSnapshot>[0]): Awaited<ReturnType<ImportSnapshot>> {
  return {
    canonical: { applied: true, createdCount: 1, retractedCount: 0, skippedExistingCount: 0, supersededCount: 0 },
    executableDecisionCount: 1, labResultCount: 0, incompleteRevisionCount: 0,
    manifestPath: `raw/clinical/fhir/${snapshot.connectionId}/${snapshot.retrievalJobId}/manifest.json`,
    manifestSha256: HASH, rawFileCount: 2, reviewDecisionCount: 0,
  };
}
function createPort(overrides: Partial<HostedRuntimeClinicalRecordsPort> = {}) {
  return {
    fetchPage: vi.fn<HostedRuntimeClinicalRecordsPort["fetchPage"]>(overrides.fetchPage ?? (async () => ({ status: "page", body: bundle([]), nextCursor: null }))),
    fetchDocument: vi.fn<NonNullable<HostedRuntimeClinicalRecordsPort["fetchDocument"]>>(overrides.fetchDocument ?? (async () => ({ status: "unavailable", errorCode: "document_unavailable", retryable: false }))),
    readRun: vi.fn<HostedRuntimeClinicalRecordsPort["readRun"]>(overrides.readRun ?? (async () => ({ run: RUN, status: "ready" }))),
    recordOutcome: vi.fn<HostedRuntimeClinicalRecordsPort["recordOutcome"]>(overrides.recordOutcome ?? (async () => undefined)),
    searchDirectory: vi.fn<HostedRuntimeClinicalRecordsPort["searchDirectory"]>(),
  };
}
function createQueryRun(queryScopeIds: string[]): HostedClinicalRecordsRunDescriptor {
  return { ...RUN, retrievalSlices: queryScopeIds.map((queryScopeId) => ({ coverage: "whole-family", queryFingerprint: hash(queryScopeId), queryScopeId, resourceType: "Observation", sliceId: "whole" })) };
}
function bundle(resources: unknown[], nextUrl?: string) {
  return JSON.stringify({ resourceType: "Bundle", type: "searchset", entry: resources.map((resource) => ({ resource })), ...(nextUrl ? { link: [{ relation: "next", url: nextUrl }] } : {}) });
}
function hash(content: string) { return createHash("sha256").update(content).digest("hex"); }
function lab(id: string) {
  return { resourceType: "Observation", id, status: "final", meta: { lastUpdated: RUN.fetchedAt }, subject: { reference: "Patient/patient-1" }, effectiveDateTime: RUN.fetchedAt,
    category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "laboratory" }] }],
    code: { coding: [{ system: "http://loinc.org", code: "4548-4", display: "Hemoglobin A1c" }] }, valueQuantity: { value: 5.4, unit: "%", code: "%", system: "http://unitsofmeasure.org" },
  };
}
function pageSequence(bodies: string[]) {
  let index = 0;
  return vi.fn<HostedRuntimeClinicalRecordsPort["fetchPage"]>(async () => {
    const body = bodies[index++];
    if (body === undefined) throw new Error("Unexpected additional page request");
    return { status: "page", body, nextCursor: index < bodies.length ? `opaque-${index + 1}` : null };
  });
}
function documentRun(): HostedClinicalRecordsRunDescriptor {
  return { ...RUN, requestedScopes: ["patient/DocumentReference.read"], grantedScopes: ["patient/DocumentReference.read"], retrievalSlices: [{ ...RUN.retrievalSlices[0]!, queryScopeId: "documents", resourceType: "DocumentReference" }] };
}
function documentPage(id = "document-1", ticket = "opaque-document-ticket") {
  const body = bundle([{ resourceType: "DocumentReference", id, status: "current", meta: { lastUpdated: RUN.fetchedAt }, subject: { reference: "Patient/patient-1" }, date: RUN.fetchedAt,
    content: [
      { attachment: { contentType: "text/plain", data: Buffer.from("inline clinical document").toString("base64") } },
      { attachment: { contentType: "text/plain", url: "Binary/" + id } },
    ],
  }]);
  return { page: { status: "page" as const, body, nextCursor: null, documents: [{ parentPageSha256: hash(body), resourceType: "DocumentReference" as const, resourceId: id, attachmentIndex: 1, ticket }] } };
}
function documentResponse(text: string) {
  return { status: "document" as const, contentBase64: Buffer.from(text).toString("base64"), mediaType: "text/plain", sha256: hash(text), byteLength: Buffer.byteLength(text) };
}
