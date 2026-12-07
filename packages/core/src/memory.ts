import {
  buildMemoryPromptBlock,
  createEmptyMemoryDocument,
  forgetMemoryRecord,
  memoryDocumentRelativePath,
  parseMemoryDocument,
  parseFrontmatterDocument,
  memoryDisplayNameSchema,
  renderMemoryDocument,
  setMemoryDisplayName as setMemoryDocumentDisplayName,
  setMemoryDemographics as setMemoryDocumentDemographics,
  resolveMemoryDemographics,
  memoryDemographicsPatchSchema,
  type MemoryDemographics,
  type SetMemoryDemographicsInput,
  type ForgetMemoryRecordInput,
  type MemoryDocument,
  type MemoryDisplayNameResolution,
  type MemoryDocumentSnapshot,
  type MemoryRecord,
  type MemorySection,
  type SetMemoryDisplayNameInput,
  type UpsertMemoryRecordInput,
  upsertMemoryRecord,
} from "@murphai/contracts";

import {
  pathExists,
  readUtf8File,
} from "./fs.ts";
import {
  stageMarkdownDocumentWrite,
  resolveSingletonMarkdownDocumentTarget,
  writeCanonicalMarkdownDocument,
} from "./markdown-documents.ts";
import {
  canonicalPathResourceForVault,
  withCanonicalResourceLocks,
} from "./operations/index.ts";
import { isVaultError } from "./errors.ts";
import { resolveVaultPath } from "./path-safety.ts";
import { commitAuditedCanonicalWrite } from "./audited-write.ts";
import { createHash } from "node:crypto";

export type {
  ForgetMemoryRecordInput,
  MemoryDocument,
  MemoryDisplayNameResolution,
  MemoryDocumentSnapshot,
  MemoryRecord,
  MemorySection,
  SetMemoryDisplayNameInput,
  UpsertMemoryRecordInput,
} from "@murphai/contracts";

export interface UpdateMemoryInput {
  expectedUpdatedAt?: string;
  now?: Date;
  recordId: string;
  section?: MemorySection | null;
  text: string;
}

export interface ForgetMemoryInput extends ForgetMemoryRecordInput {
  expectedUpdatedAt?: string;
}

export class MemoryRecordNotFoundError extends Error {
  readonly code = "MEMORY_RECORD_NOT_FOUND";

  constructor() {
    super("The requested canonical memory record does not exist.");
    this.name = "MemoryRecordNotFoundError";
  }
}

export class MemoryRecordConflictError extends Error {
  readonly code = "MEMORY_RECORD_CONFLICT";

  constructor() {
    super("The canonical memory record changed after it was read.");
    this.name = "MemoryRecordConflictError";
  }
}

export class MemoryPersistenceError extends Error {
  readonly code = "MEMORY_PERSISTENCE_INVALID";

  constructor() {
    super("The canonical memory write could not be verified after it completed.");
    this.name = "MemoryPersistenceError";
  }
}

export function resolveMemoryDocumentPath(vaultRoot: string): string {
  return resolveVaultPath(vaultRoot, memoryDocumentRelativePath).absolutePath;
}

export async function readMemoryDocument(
  vaultRoot: string,
): Promise<MemoryDocumentSnapshot> {
  const resolved = resolveVaultPath(vaultRoot, memoryDocumentRelativePath);
  if (!(await pathExists(resolved.absolutePath))) {
    const document = createEmptyMemoryDocument();
    return {
      ...document,
      exists: false,
      markdown: renderMemoryDocument({ document }),
      sourcePath: resolved.relativePath,
      updatedAt: null,
    };
  }

  const markdown = await readUtf8File(vaultRoot, memoryDocumentRelativePath);
  const document = parseMemoryDocument({
    sourcePath: resolved.relativePath,
    text: markdown,
  });

  return {
    ...document,
    exists: true,
    markdown,
    sourcePath: resolved.relativePath,
    updatedAt: document.frontmatter.updatedAt,
  };
}

/** Fallback for vaults that predate display names in structured memory. */
export async function readLegacyProfileName(vaultRoot: string) {
  let markdown: string;
  try {
    markdown = await readUtf8File(vaultRoot, "bank/profile.md");
  } catch (error) {
    if (isVaultError(error) && error.code === "VAULT_FILE_MISSING") return null;
    throw error;
  }
  const { attributes } = parseFrontmatterDocument(markdown);
  const name = memoryDisplayNameSchema.safeParse(attributes.displayName);
  const updatedAt = typeof attributes.updatedAt === "string" ? Date.parse(attributes.updatedAt) : NaN;
  return name.success && Number.isFinite(updatedAt)
    ? { displayName: name.data, occurredAt: new Date(updatedAt).toISOString() }
    : null;
}

export async function getMemoryRecord(
  vaultRoot: string,
  recordId: string,
): Promise<MemoryRecord | null> {
  const snapshot = await readMemoryDocument(vaultRoot);
  return snapshot.records.find((record) => record.id === recordId) ?? null;
}

export async function upsertMemory(
  vaultRoot: string,
  input: UpsertMemoryRecordInput,
): Promise<{
  created: boolean;
  document: MemoryDocumentSnapshot;
  record: MemoryRecord;
}> {
  return await withLockedMemoryDocument(vaultRoot, async () => {
    const snapshot = await readMemoryDocument(vaultRoot);
    return await persistUpsertMemory(vaultRoot, snapshot, input);
  });
}

export async function setMemoryDisplayName(
  vaultRoot: string,
  input: SetMemoryDisplayNameInput,
): Promise<{
  changed: boolean;
  created: boolean;
  document: MemoryDocumentSnapshot;
  record: MemoryRecord;
}> {
  return await withLockedMemoryDocument(vaultRoot, async () => {
    const snapshot = await readMemoryDocument(vaultRoot);
    const next = setMemoryDocumentDisplayName(snapshot, input);
    if (next.document === snapshot) {
      return {
        changed: false,
        created: false,
        document: snapshot,
        record: next.record,
      };
    }
    const markdown = renderMemoryDocument({ document: next.document });
    await writeCanonicalMarkdownDocument({
      vaultRoot,
      operationType: "memory_upsert",
      summary: `Set memory display name ${next.record.id}`,
      occurredAt: input.now,
      target: resolveSingletonMarkdownDocumentTarget({
        relativePath: memoryDocumentRelativePath,
        created: !snapshot.exists,
      }),
      markdown,
      audit: {
        action: "memory_upsert",
        commandName: "core.setMemoryDisplayName",
        summary: "Set memory display name.",
        targetIds: [next.record.id],
      },
    });
    const persisted = await readPersistedMemoryRecord(
      vaultRoot,
      next.record.id,
      markdown,
    );

    return {
      changed: true,
      created: next.created,
      document: persisted.document,
      record: persisted.record,
    };
  });
}

export async function readMemoryDemographics(vaultRoot: string): Promise<MemoryDemographics> {
  // Absent memory resolves to known empty. Unreadable or structurally invalid
  // memory throws, so a failed read can never publish a false empty projection.
  return resolveMemoryDemographics(await readMemoryDocument(vaultRoot));
}

export async function setMemoryDemographics(
  vaultRoot: string,
  input: SetMemoryDemographicsInput & {
    memberAction?: { actionId: string; requestedAt: string };
  },
): Promise<{
  status: "applied" | "unchanged" | "rejected";
  reason: "demographics_unresolved" | null;
  demographics: MemoryDemographics;
}> {
  return withLockedMemoryDocument(vaultRoot, async () => {
    const { memberAction, ...patch } = input;
    const snapshot = await readMemoryDocument(vaultRoot);
    const payloadHash = memberAction ? createHash("sha256").update(JSON.stringify({
      patch: memoryDemographicsPatchSchema.parse({
        birthYear: patch.birthYear, age: patch.age, biologicalSex: patch.biologicalSex,
      }),
      requestedAt: memberAction.requestedAt,
    })).digest("hex") : null;
    const previous = snapshot.frontmatter.lastDemographicsAction;
    if (memberAction && previous?.actionId === memberAction.actionId) {
      if (previous.payloadHash !== payloadHash) throw new MemoryRecordConflictError();
      return {
        status: previous.status,
        reason: previous.status === "rejected" ? "demographics_unresolved" : null,
        demographics: await resolveMemoryDemographics(snapshot),
      };
    }
    const patched = setMemoryDocumentDemographics(snapshot, {
      ...patch,
      ...(memberAction ? { asOf: memberAction.requestedAt.slice(0, 10) } : {}),
    });
    const patchedDemographics = await resolveMemoryDemographics(patched);
    // A statement that would leave birth facts in conflict (a year against a
    // saved full DOB) changes nothing: the receipt says rejected and memory
    // keeps its last consistent state.
    const status = patchedDemographics.status === "unresolved" ? "rejected"
      : patched === snapshot ? "unchanged" : "applied";
    let next: MemoryDocument = status === "rejected" ? snapshot : patched;
    const demographics = status === "rejected" ? await resolveMemoryDemographics(snapshot) : patchedDemographics;
    if (memberAction && payloadHash) {
      next = { records: next.records, frontmatter: { ...next.frontmatter,
        lastDemographicsAction: { actionId: memberAction.actionId, payloadHash, status },
      } };
    }
    if (next !== snapshot) {
      const markdown = renderMemoryDocument({ document: next });
      await writeCanonicalMarkdownDocument({
        vaultRoot, operationType: "memory_upsert", summary: "Set memory demographics",
        occurredAt: input.now,
        target: resolveSingletonMarkdownDocumentTarget({
          relativePath: memoryDocumentRelativePath, created: !snapshot.exists,
        }),
        markdown,
        audit: { action: "memory_upsert", commandName: "core.setMemoryDemographics",
          summary: "Set memory demographics.", targetIds: [] },
      });
      await readPersistedMemoryDocument(vaultRoot, markdown);
    }
    return { status, reason: status === "rejected" ? "demographics_unresolved" : null, demographics };
  });
}

export async function updateMemory(
  vaultRoot: string,
  input: UpdateMemoryInput,
): Promise<{
  document: MemoryDocumentSnapshot;
  record: MemoryRecord;
}> {
  return await withLockedMemoryDocument(vaultRoot, async () => {
    const result = await commitAuditedCanonicalWrite({
      vaultRoot,
      operationType: "memory_update",
      summary: `Update memory record ${input.recordId}`,
      occurredAt: input.now,
      audit: {
        action: "memory_upsert",
        commandName: "core.updateMemory",
        summary: `Updated memory record ${input.recordId}.`,
        targetIds: [input.recordId],
      },
      mutate: async ({ batch, vaultRoot: lockedVaultRoot }) => {
        const snapshot = await readMemoryDocument(lockedVaultRoot);
        const existing = snapshot.records.find((record) => record.id === input.recordId) ?? null;
        if (existing === null) {
          throw new MemoryRecordNotFoundError();
        }
        assertExpectedMemoryUpdatedAt(existing, input.expectedUpdatedAt);

        const next = upsertMemoryRecord(snapshot, {
          now: resolveNextMemoryUpdatedAt(existing.updatedAt, input.now),
          recordId: input.recordId,
          section: input.section ?? existing.section,
          text: input.text,
        });
        const markdown = renderMemoryDocument({ document: next.document });
        await stageMarkdownDocumentWrite(
          batch,
          resolveSingletonMarkdownDocumentTarget({
            relativePath: memoryDocumentRelativePath,
            created: !snapshot.exists,
          }),
          markdown,
        );

        return {
          result: {
            expectedMarkdown: markdown,
            recordId: next.record.id,
          },
          changes: [
            {
              path: memoryDocumentRelativePath,
              op: snapshot.exists ? "update" : "create",
            },
          ],
        };
      },
    });
    const persisted = await readPersistedMemoryRecord(
      vaultRoot,
      result.result.recordId,
      result.result.expectedMarkdown,
    );

    return {
      document: persisted.document,
      record: persisted.record,
    };
  });
}

export async function forgetMemory(
  vaultRoot: string,
  input: ForgetMemoryInput,
): Promise<{
  document: MemoryDocumentSnapshot;
  existed: boolean;
  record: MemoryRecord | null;
}> {
  return await withLockedMemoryDocument(vaultRoot, async () => {
    const snapshot = await readMemoryDocument(vaultRoot);
    const existing = snapshot.records.find((record) => record.id === input.recordId) ?? null;
    if (existing !== null) {
      assertExpectedMemoryUpdatedAt(existing, input.expectedUpdatedAt);
    }
    const next = forgetMemoryRecord(snapshot, input);
    if (next.record === null) {
      return {
        document: snapshot,
        existed: false,
        record: null,
      };
    }
    const markdown = renderMemoryDocument({ document: next.document });
    await writeCanonicalMarkdownDocument({
      vaultRoot,
      operationType: "memory_forget",
      summary: `Forget memory record ${next.record.id}`,
      target: resolveSingletonMarkdownDocumentTarget({
        relativePath: memoryDocumentRelativePath,
        created: !snapshot.exists,
      }),
      markdown,
      audit: {
        action: "memory_forget",
        commandName: "core.forgetMemory",
        summary: `Forgot memory record ${next.record.id}.`,
        targetIds: [next.record.id],
      },
    });
    const nextSnapshot = await readPersistedMemoryDocument(vaultRoot, markdown);

    return {
      document: nextSnapshot,
      existed: true,
      record: next.record,
    };
  });
}

function assertExpectedMemoryUpdatedAt(
  record: MemoryRecord,
  expectedUpdatedAt: string | undefined,
): void {
  if (
    expectedUpdatedAt !== undefined
    && expectedUpdatedAt !== record.updatedAt
  ) {
    throw new MemoryRecordConflictError();
  }
}

function resolveNextMemoryUpdatedAt(
  currentUpdatedAt: string,
  requestedNow: Date | undefined,
): Date {
  const next = requestedNow ?? new Date();
  const currentTime = Date.parse(currentUpdatedAt);
  if (!Number.isFinite(currentTime) || next.getTime() > currentTime) {
    return next;
  }
  return new Date(currentTime + 1);
}

export async function buildMemoryCorePromptBlock(vaultRoot: string): Promise<string | null> {
  return buildMemoryPromptBlock(await readMemoryDocument(vaultRoot));
}

async function withLockedMemoryDocument<TResult>(
  vaultRoot: string,
  run: () => Promise<TResult>,
): Promise<TResult> {
  return await withCanonicalResourceLocks({
    vaultRoot,
    resources: [await canonicalPathResourceForVault(vaultRoot, memoryDocumentRelativePath)],
    run,
  });
}

async function readPersistedMemoryRecord(
  vaultRoot: string,
  recordId: string,
  expectedMarkdown: string,
): Promise<{
  document: MemoryDocumentSnapshot;
  record: MemoryRecord;
}> {
  const document = await readPersistedMemoryDocument(vaultRoot, expectedMarkdown);
  const record = document.records.find((entry) => entry.id === recordId) ?? null;
  if (record === null) {
    throw new MemoryPersistenceError();
  }

  return {
    document,
    record,
  };
}

async function readPersistedMemoryDocument(
  vaultRoot: string,
  expectedMarkdown: string,
): Promise<MemoryDocumentSnapshot> {
  let document: MemoryDocumentSnapshot;
  try {
    document = await readMemoryDocument(vaultRoot);
  } catch {
    throw new MemoryPersistenceError();
  }
  if (document.markdown !== expectedMarkdown) {
    throw new MemoryPersistenceError();
  }
  return document;
}

async function persistUpsertMemory(
  vaultRoot: string,
  snapshot: MemoryDocumentSnapshot,
  input: UpsertMemoryRecordInput,
): Promise<{
  created: boolean;
  document: MemoryDocumentSnapshot;
  record: MemoryRecord;
}> {
  const next = upsertMemoryRecord(snapshot, input);
  const markdown = renderMemoryDocument({ document: next.document });
  await writeCanonicalMarkdownDocument({
    vaultRoot,
    operationType: "memory_upsert",
    summary: `Upsert memory record ${next.record.id}`,
    target: resolveSingletonMarkdownDocumentTarget({
      relativePath: memoryDocumentRelativePath,
      created: !snapshot.exists,
    }),
    markdown,
    audit: {
      action: "memory_upsert",
      commandName: "core.upsertMemory",
      summary: `Upserted memory record ${next.record.id}.`,
      targetIds: [next.record.id],
    },
  });
  const persisted = await readPersistedMemoryRecord(
    vaultRoot,
    next.record.id,
    markdown,
  );

  return {
    created: next.created,
    document: persisted.document,
    record: persisted.record,
  };
}
