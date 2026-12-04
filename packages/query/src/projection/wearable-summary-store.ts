import {
  expectEnumString,
  expectNullableString,
  expectNumber,
  expectString,
  withSectionDatabase,
  type DatabaseSync,
  type QueryProjectionLocation,
  type SqliteRow,
} from "./schema.ts";
import {
  normalizeWearableProviders,
  wearableProviderRowKeys,
} from "./provider-scope.ts";
import {
  createWearableSummaryEncoder,
  decodeWearableSummaryValue,
  readWearableSummaryShapes,
} from "./wearable-summary-shapes.ts";

const decodedWearableSummaryValues = new WeakMap<QueryWearableSummaryRow, unknown>();

export function readDecodedWearableSummaryValue(row: QueryWearableSummaryRow): unknown {
  return decodedWearableSummaryValues.get(row);
}

export const QUERY_WEARABLE_SUMMARY_KINDS = [
  "activity",
  "body_state",
  "recovery",
  "sleep",
  "source_health",
] as const;

export type QueryWearableSummaryKind = typeof QUERY_WEARABLE_SUMMARY_KINDS[number];

export interface QueryWearableSummaryRow {
  id: string;
  providerScopeJson: string;
  providerScopeKey: string;
  sortRank: number;
  summaryDate: string | null;
  summaryJson: string;
  summaryKind: QueryWearableSummaryKind;
}

export interface QueryWearableSummaryRowSet {
  providerFilterWasProvided: boolean;
  providers: string[];
  rows: QueryWearableSummaryRow[];
}

export interface ReadWearableSummaryRowsFilters {
  from?: string;
  providers?: readonly string[];
  summaryKinds?: readonly QueryWearableSummaryKind[];
  to?: string;
}

export function insertWearableSummaryRows(
  database: DatabaseSync,
  wearableSummaries: readonly QueryWearableSummaryRow[],
): void {
  const encode = createWearableSummaryEncoder(database);
  const insertWearableSummary = database.prepare(`
    INSERT INTO query_wearable_summaries (
      id,
      provider_scope_key,
      provider_scope_json,
      summary_kind,
      summary_date,
      sort_rank,
      summary_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  wearableSummaries.forEach((row) => {
    insertWearableSummary.run(
      row.id,
      row.providerScopeKey,
      row.providerScopeJson,
      row.summaryKind,
      row.summaryDate,
      row.sortRank,
      encode(row.summaryJson),
    );
  });
}

/** Provider-filtered views of one ordered row read, with the same scope keys as SQLite. */
export function groupWearableSummaryRowsByProvider(rows: readonly QueryWearableSummaryRow[]) {
  const groups = new Map<string, QueryWearableSummaryRow[]>();
  for (const row of rows) {
    const group = groups.get(row.providerScopeKey);
    if (group) group.push(row);
    else groups.set(row.providerScopeKey, [row]);
  }
  return (provider: string): QueryWearableSummaryRowSet => {
    const providers = normalizeWearableProviders([provider]);
    const [scopeKey] = wearableProviderRowKeys(providers);
    return { providerFilterWasProvided: true, providers, rows: scopeKey ? groups.get(scopeKey) ?? [] : [] };
  };
}

export function readWearableSummaryRows(
  source: QueryProjectionLocation | DatabaseSync,
  filters: ReadWearableSummaryRowsFilters = {},
): QueryWearableSummaryRowSet {
  const providerFilterWasProvided = filters.providers !== undefined;
  const providers = normalizeWearableProviders(filters.providers);
  const summaryKinds = filters.summaryKinds === undefined
    ? null
    : [...new Set(filters.summaryKinds)];

  if (
    (providerFilterWasProvided && providers.length === 0)
    || (summaryKinds !== null && summaryKinds.length === 0)
  ) {
    return {
      providerFilterWasProvided,
      providers,
      rows: [],
    };
  }

  return withSectionDatabase(source, "wearables", (database) => {
    // Dictionary and rows come from this one open file, which is one generation.
    return {
      providerFilterWasProvided,
      providers,
      rows: readRows(database, {
        from: filters.from,
        providerRowKeys: providers.length > 0 ? wearableProviderRowKeys(providers) : null,
        summaryKinds,
        to: filters.to,
      }),
    };
  });
}

function readRows(
  database: DatabaseSync,
  filters: {
    from?: string;
    providerRowKeys: readonly string[] | null;
    summaryKinds: readonly QueryWearableSummaryKind[] | null;
    to?: string;
  },
): QueryWearableSummaryRow[] {
  const clauses: string[] = [];
  const parameters: string[] = [];

  if (filters.providerRowKeys) {
    clauses.push(`provider_scope_key IN (${filters.providerRowKeys.map(() => "?").join(", ")})`);
    parameters.push(...filters.providerRowKeys);
  }

  if (filters.summaryKinds) {
    clauses.push(`summary_kind IN (${filters.summaryKinds.map(() => "?").join(", ")})`);
    parameters.push(...filters.summaryKinds);
  }

  const dateClauses: string[] = [];
  if (filters.from) {
    dateClauses.push("summary_date >= ?");
    parameters.push(filters.from);
  }
  if (filters.to) {
    dateClauses.push("summary_date <= ?");
    parameters.push(filters.to);
  }
  if (dateClauses.length > 0) {
    const preserveSourceHealth = filters.summaryKinds === null
      || filters.summaryKinds.includes("source_health");
    clauses.push(
      preserveSourceHealth
        ? `(summary_kind = 'source_health' OR (${dateClauses.join(" AND ")}))`
        : `(${dateClauses.join(" AND ")})`,
    );
  }

  const shapes = readWearableSummaryShapes(database);
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const rows = database.prepare(`
    SELECT
      id,
      provider_scope_key AS providerScopeKey,
      provider_scope_json AS providerScopeJson,
      summary_kind AS summaryKind,
      summary_date AS summaryDate,
      sort_rank AS sortRank,
      summary_json AS summaryJson
    FROM query_wearable_summaries
    ${whereSql}
    ORDER BY summary_kind ASC, summary_date DESC, sort_rank ASC
  `).iterate(...parameters);
  return Array.from(rows, row => decodeStoredWearableSummaryRow(row, shapes));
}

function decodeStoredWearableSummaryRow(
  row: SqliteRow,
  shapes: ReadonlyMap<number, string[]>,
): QueryWearableSummaryRow {
  const rawSummaryJson = expectString(row.summaryJson, "query_wearable_summaries.summary_json");
  const decodedValue = decodeWearableSummaryValue(rawSummaryJson, shapes);
  const summaryRow: Omit<QueryWearableSummaryRow, "summaryJson"> = {
    id: expectString(row.id, "query_wearable_summaries.id"),
    providerScopeJson: expectString(
      row.providerScopeJson,
      "query_wearable_summaries.provider_scope_json",
    ),
    providerScopeKey: expectString(
      row.providerScopeKey,
      "query_wearable_summaries.provider_scope_key",
    ),
    sortRank: expectNumber(row.sortRank, "query_wearable_summaries.sort_rank"),
    summaryDate: expectNullableString(row.summaryDate, "query_wearable_summaries.summary_date"),
    summaryKind: expectEnumString(
      row.summaryKind,
      "query_wearable_summaries.summary_kind",
      QUERY_WEARABLE_SUMMARY_KINDS,
    ),
  };
  let cachedSummaryJson: string | undefined;
  let customSummaryJson: string | undefined;
  Object.defineProperty(summaryRow, "summaryJson", {
    configurable: true,
    enumerable: true,
    get() {
      if (customSummaryJson !== undefined) {
        return customSummaryJson;
      }
      if (cachedSummaryJson === undefined) {
        cachedSummaryJson = JSON.stringify(decodedValue);
      }
      return cachedSummaryJson;
    },
    set(next: string) {
      customSummaryJson = next;
      cachedSummaryJson = next;
      decodedWearableSummaryValues.delete(materialized);
    },
  });
  const materialized = summaryRow as QueryWearableSummaryRow;
  decodedWearableSummaryValues.set(materialized, decodedValue);
  return materialized;
}
