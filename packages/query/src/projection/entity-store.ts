import type { CanonicalEntity } from "../canonical-entities.ts";
import { compareCanonicalEntities } from "../canonical-entities.ts";
import type { QueryRecordData } from "../query-record-data.ts";
import type { QueryCanonicalEntityFilters } from "../query-projection-types.ts";
import type { VaultSourceSnapshot } from "../vault-source.ts";
import {
  expectString,
  withSectionDatabase,
  parseJsonValue,
  readMeta,
  type DatabaseSync,
  type QueryProjectionLocation,
  type SqliteRow,
} from "./schema.ts";

interface QueryProjectionEntityRow {
  entity_json: string;
}

export function insertQueryEntities(
  database: DatabaseSync,
  projectedEntities: readonly CanonicalEntity[],
): void {
  const insertEntity = database.prepare(`
    INSERT INTO query_entities (
      entity_id,
      sort_rank,
      primary_lookup_id,
      family,
      record_class,
      kind,
      status,
      stream,
      experiment_slug,
      occurred_at,
      date,
      title,
      tags_json,
      entity_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  projectedEntities.forEach((entity, index) => {
    insertEntity.run(
      entity.entityId,
      index,
      entity.primaryLookupId,
      entity.family,
      entity.recordClass,
      entity.kind,
      entity.status,
      entity.stream,
      entity.experimentSlug,
      entity.occurredAt,
      entity.date,
      entity.title,
      JSON.stringify(entity.tags),
      JSON.stringify(entity),
    );
  });
}

export function readStoredVaultSource(
  source: QueryProjectionLocation | DatabaseSync,
): VaultSourceSnapshot {
  return withSectionDatabase(source, "entities", (database) => {
    const entityRows = database.prepare(`
      SELECT entity_json
      FROM query_entities
      ORDER BY sort_rank ASC
    `).all().map((row) => decodeQueryProjectionEntityRow(row));

    return {
      metadata: parseJsonValue<QueryRecordData | null>(readMeta(database, "metadata_json"), null),
      entities: entityRows
        .map((row) => parseJsonValue<CanonicalEntity | null>(row.entity_json, null))
        .filter((entity): entity is CanonicalEntity => entity !== null)
        .sort(compareCanonicalEntities),
    };
  });
}

export function listStoredCanonicalEntities(
  source: QueryProjectionLocation | DatabaseSync,
  filters: QueryCanonicalEntityFilters,
): CanonicalEntity[] {
  return withSectionDatabase(source, "entities", (database) => {
    return queryStoredCanonicalEntities(database, filters);
  });
}

function appendCanonicalEntityFilterClauses(
  filters: QueryCanonicalEntityFilters,
  whereClauses: string[],
  parameters: Array<string | number>,
): void {
  if (filters.family) {
    whereClauses.push("family = ?");
    parameters.push(filters.family);
  }
  for (const [column, values] of [
    ["family", filters.families], ["stream", filters.streams],
  ] as const) {
    if (values?.length) {
      whereClauses.push(`${column} IN (${values.map(() => "?").join(", ")})`);
      parameters.push(...values);
    }
  }
  if (filters.kinds?.length) {
    let kindMatch = `kind IN (${filters.kinds.map(() => "?").join(", ")})`;
    parameters.push(...filters.kinds);
    if (filters.kindAliasFamilies?.length) {
      kindMatch = `(${kindMatch} OR family IN (${filters.kindAliasFamilies.map(() => "?").join(", ")}))`;
      parameters.push(...filters.kindAliasFamilies);
    }
    whereClauses.push(kindMatch);
  }
  if (filters.status) {
    whereClauses.push("status = ?");
    parameters.push(filters.status);
  }
  if (filters.experimentSlug) {
    whereClauses.push("experiment_slug = ?");
    parameters.push(filters.experimentSlug);
  }
  if (filters.tags?.length) {
    whereClauses.push(`EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value IN (${filters.tags.map(() => "?").join(", ")}))`);
    parameters.push(...filters.tags);
  }
  appendCanonicalEntityDateClauses(filters, whereClauses, parameters);
}

function appendCanonicalEntityDateClauses(
  filters: QueryCanonicalEntityFilters,
  whereClauses: string[],
  parameters: Array<string | number>,
): void {
  const dateClauses: string[] = [];
  // In listEntities an undated record precedes every date (including a to-only bound).
  const date = filters.canonicalOrder
    ? "COALESCE(substr(date, 1, 10), substr(occurred_at, 1, 10), '')"
    : "COALESCE(date, substr(occurred_at, 1, 10))";
  if (filters.from) {
    dateClauses.push(`${date} >= ?`);
    parameters.push(filters.from);
  }
  if (filters.to) {
    dateClauses.push(`${date} <= ?`);
    parameters.push(filters.to);
  }
  if (dateClauses.length) {
    const bounds = dateClauses.join(" AND ");
    // The meal owner trims source whitespace and collapses imported revisions
    // before applying dates. Keep those candidates and undated legacy rows.
    whereClauses.push(filters.includeDeviceMealRevisions
      ? `((${bounds}) OR date IS NULL OR json_extract(entity_json, '$.attributes.source') GLOB '*device*')`
      : bounds);
  }
}

const OFFSETLESS_ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/u;

function parseSqliteCompatibleUtcTimestamp(value: string): number {
  const trimmed = value.trim();
  if (!trimmed) {
    return Number.NaN;
  }
  // Match SQLite julianday(): offset-less ISO timestamps are interpreted as UTC.
  if (OFFSETLESS_ISO_TIMESTAMP_PATTERN.test(trimmed)) {
    const normalized = trimmed.includes("T") || trimmed.includes(" ")
      ? `${trimmed.replace(" ", "T")}Z`
      : `${trimmed}T00:00:00Z`;
    return Date.parse(normalized);
  }
  return Date.parse(trimmed);
}

export function parseAutomaticMealPhotoCloseoutOccurrenceTime(
  occurrenceTimestamp: string,
): number {
  const occurrenceTime = Date.parse(occurrenceTimestamp);
  if (!Number.isFinite(occurrenceTime)) {
    throw new TypeError("Automatic meal closeout requires a valid occurrence timestamp.");
  }
  return occurrenceTime;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function hasAutomaticMealRetainedPhotoAttachment(attachments: unknown): boolean {
  const entries = Array.isArray(attachments)
    ? attachments
    : isPlainRecord(attachments)
      ? Object.values(attachments)
      : [];
  return entries.some(
    (attachment) =>
      isPlainRecord(attachment)
      && attachment.kind === "photo"
      && attachment.role === "photo",
  );
}

export function selectAutomaticMealPhotoCloseoutEntities(
  entities: readonly CanonicalEntity[],
  occurrenceTimestamp: string,
  limit?: number | null,
): CanonicalEntity[] {
  const occurrenceTime = parseAutomaticMealPhotoCloseoutOccurrenceTime(occurrenceTimestamp);
  const candidates: Array<{ entity: CanonicalEntity; hasRetryEvidence: boolean }> = [];

  for (const entity of entities) {
    if (entity.family !== "event" || entity.kind !== "meal") {
      continue;
    }
    const externalRef = isPlainRecord(entity.attributes.externalRef)
      ? entity.attributes.externalRef
      : null;
    if (
      externalRef?.system !== "meal-photo-capture"
      || externalRef.resourceType !== "photo"
    ) {
      continue;
    }
    const rawRetryAt =
      entity.attributes.photoReviewedAt
      ?? (entity.attributes.photoCapturedAt == null ? entity.attributes.recordedAt : null);
    const retryAtTime = typeof rawRetryAt === "string"
      ? parseSqliteCompatibleUtcTimestamp(rawRetryAt)
      : Number.NaN;
    const hasRetryEvidence = Number.isFinite(retryAtTime) && retryAtTime >= occurrenceTime;
    const hasRetainedPhoto = hasAutomaticMealRetainedPhotoAttachment(entity.attributes.attachments);
    if (!hasRetryEvidence && !hasRetainedPhoto) {
      continue;
    }
    candidates.push({ entity, hasRetryEvidence });
  }

  candidates.sort((left, right) => {
    const priorityDiff = (left.hasRetryEvidence ? 0 : 1) - (right.hasRetryEvidence ? 0 : 1);
    if (priorityDiff !== 0) {
      return priorityDiff;
    }
    const leftKey = left.entity.occurredAt ?? left.entity.date ?? left.entity.entityId;
    const rightKey = right.entity.occurredAt ?? right.entity.date ?? right.entity.entityId;
    const keyDiff = compareCodePoints(leftKey, rightKey);
    if (keyDiff !== 0) {
      return keyDiff;
    }
    return compareCodePoints(left.entity.entityId, right.entity.entityId);
  });

  const ordered = candidates.map((candidate) => candidate.entity);
  if (limit === undefined || limit === null) {
    return ordered;
  }
  return ordered.slice(0, normalizeCanonicalEntityLimit(limit));
}

function appendAutomaticMealPhotoCloseoutSql(
  occurrenceTimestamp: string,
  whereClauses: string[],
  parameters: Array<string | number>,
): string {
  const occurrenceTime = parseAutomaticMealPhotoCloseoutOccurrenceTime(occurrenceTimestamp);
  const occurrenceAt = new Date(occurrenceTime).toISOString();
  const retryEvidence = "julianday(COALESCE(json_extract(entity_json, '$.attributes.photoReviewedAt'), CASE WHEN json_extract(entity_json, '$.attributes.photoCapturedAt') IS NULL THEN json_extract(entity_json, '$.attributes.recordedAt') END)) >= julianday(?)";
  whereClauses.push(
    "family = 'event' AND kind = 'meal'",
    "json_extract(entity_json, '$.attributes.externalRef.system') = 'meal-photo-capture'",
    "json_extract(entity_json, '$.attributes.externalRef.resourceType') = 'photo'",
    `(${retryEvidence} OR EXISTS (
      SELECT 1 FROM json_each(entity_json, '$.attributes.attachments') AS attachment
      WHERE json_extract(attachment.value, '$.kind') = 'photo'
        AND json_extract(attachment.value, '$.role') = 'photo'
    ))`,
  );
  parameters.push(occurrenceAt, occurrenceAt);
  // Apply both eligibility and retry priority before LIMIT. Within each
  // class preserve the existing oldest-first canonical ordering.
  return `CASE WHEN ${retryEvidence} THEN 0 ELSE 1 END,
    COALESCE(occurred_at, date, entity_id) ASC, entity_id ASC`;
}

function queryStoredCanonicalEntities(
  database: DatabaseSync,
  filters: QueryCanonicalEntityFilters,
): CanonicalEntity[] {
  const whereClauses: string[] = [];
  const parameters: Array<string | number> = [];
  appendCanonicalEntityFilterClauses(filters, whereClauses, parameters);

  const orderSql = filters.automaticMealPhotoCloseoutAt !== undefined
    ? appendAutomaticMealPhotoCloseoutSql(filters.automaticMealPhotoCloseoutAt, whereClauses, parameters)
    : filters.canonicalOrder
      ? "sort_rank ASC"
      : "COALESCE(date, substr(occurred_at, 1, 10)) DESC, occurred_at DESC, sort_rank ASC";

  const limit = filters.limit === null ? null : normalizeCanonicalEntityLimit(filters.limit ?? 1_000);
  const limitSql = limit === null ? "" : "LIMIT ?";
  if (limit !== null) {
    parameters.push(limit);
  }
  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const rows = database.prepare(`
    SELECT entity_json
    FROM query_entities
    ${whereSql}
    ORDER BY ${orderSql}
    ${limitSql}
  `).all(...parameters).map((row) => decodeQueryProjectionEntityRow(row));

  const entities = rows
    .map((row) => parseJsonValue<CanonicalEntity | null>(row.entity_json, null))
    .filter((entity): entity is CanonicalEntity => entity !== null);
  return filters.automaticMealPhotoCloseoutAt === undefined
    ? entities.sort(compareCanonicalEntities)
    : entities;
}

export function normalizeCanonicalEntityLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    return 1_000;
  }
  return Math.min(value, 10_000);
}

function decodeQueryProjectionEntityRow(row: SqliteRow): QueryProjectionEntityRow {
  return {
    entity_json: expectString(row.entity_json, "query_entities.entity_json"),
  };
}
