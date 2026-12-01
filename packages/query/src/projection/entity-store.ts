import type { CanonicalEntity } from "../canonical-entities.ts";
import { compareCanonicalEntities } from "../canonical-entities.ts";
import type { QueryRecordData } from "../query-record-data.ts";
import type { QueryCanonicalEntityFilters } from "../query-projection-types.ts";
import type { VaultSourceSnapshot } from "../vault-source.ts";
import {
  expectString,
  openQueryProjectionSection,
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
  location: QueryProjectionLocation,
): VaultSourceSnapshot {
  const database = openQueryProjectionSection(location, "entities");

  try {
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
  } finally {
    database.close();
  }
}

export function readStoredVaultMetadata(
  location: QueryProjectionLocation,
): QueryRecordData | null {
  const database = openQueryProjectionSection(location, "entities");

  try {
    return parseJsonValue<QueryRecordData | null>(readMeta(database, "metadata_json"), null);
  } finally {
    database.close();
  }
}

export function listStoredCanonicalEntities(
  location: QueryProjectionLocation,
  filters: QueryCanonicalEntityFilters,
): CanonicalEntity[] {
  const database = openQueryProjectionSection(location, "entities");

  try {
    return queryStoredCanonicalEntities(database, filters);
  } finally {
    database.close();
  }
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

function appendAutomaticMealPhotoCloseoutSql(
  occurrenceTimestamp: string,
  whereClauses: string[],
  parameters: Array<string | number>,
): string {
  const occurrenceTime = Date.parse(occurrenceTimestamp);
  if (!Number.isFinite(occurrenceTime)) {
    throw new TypeError("Automatic meal closeout requires a valid occurrence timestamp.");
  }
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

function normalizeCanonicalEntityLimit(value: number): number {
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
