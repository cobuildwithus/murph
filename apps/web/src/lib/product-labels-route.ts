import "server-only";

import { timingSafeEqual } from "node:crypto";

import {
  formatHostedExecutionSafeLogErrorDetails,
} from "./hosted-execution/logging";
import { ProductLabelsSearchFailureError } from "./product-labels";

const DATA_API_KEY_ENV = "MURPH_DATA_API_KEY";
const DEFAULT_PRODUCT_LABELS_LIMIT = 1;
const MAX_PRODUCT_LABELS_LIMIT = 50;
const MAX_BATCH_QUERIES = 50;
const BATCH_SEARCH_CONCURRENCY = 3;
const MAX_SEARCH_QUERY_LENGTH = 256;
const MAX_BATCH_BODY_BYTES = 32 * 1024;
const GTIN_LENGTHS = new Set([8, 12, 13, 14]);

type ProductLabelsFailureContext = Readonly<Record<
  string,
  boolean | number | string
>>;

type ProductLabelsLookupParam =
  | { key: "id"; value: string }
  | { key: "q"; value: string }
  | { key: "upc"; value: string };

type ProductLabelsRouteQueries<TItem> = {
  getByIds: (input: { ids: string[]; includeOffMarket: boolean }) => Promise<ReadonlyMap<string, TItem>>;
  getById: (input: {
    id: string;
    includeOffMarket: boolean;
  }) => Promise<TItem | null>;
  getByUpc: (input: {
    includeOffMarket: boolean;
    upc: string;
  }) => Promise<TItem | null>;
  search: (input: {
    genericOnly?: boolean;
    includeOffMarket: boolean;
    limit: number;
    q: string;
  }) => Promise<TItem[]>;
};

type ProductLabelsRouteConfig<TItem> = ProductLabelsRouteQueries<TItem> & {
  bareGtinQueryPriority?: "id" | "upc";
  errorCodes: {
    failed: string;
    unconfigured: string;
  };
  isUnconfiguredError?: (error: unknown) => boolean;
  numericExactIdPrefix?: `${string}:`;
  projectCompactItem?: (item: TItem) => unknown;
  projectNutritionItem?: (item: TItem) => unknown;
  supportsGenericOnly?: boolean;
};

export function createProductLabelsRouteHandlers<TItem>(
  config: ProductLabelsRouteConfig<TItem>,
): {
  GET: (request: Request) => Promise<Response>;
  POST: (request: Request) => Promise<Response>;
} {
  function authorizeRequest(request: Request): Response | null {
    try {
      return requireApiKey(request);
    } catch {
      return json({ error: config.errorCodes.unconfigured }, { status: 500 });
    }
  }

  function apiFailed(
    error: unknown,
    context: ProductLabelsFailureContext,
  ): Response {
    if (config.isUnconfiguredError?.(error)) {
      console.error(config.errorCodes.unconfigured, {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return json({ error: config.errorCodes.unconfigured }, { status: 500 });
    }

    console.error(config.errorCodes.failed, {
      ...formatProductLabelsSafeLogErrorDetails(error, config.errorCodes.failed),
      ...context,
    });
    return json({ error: config.errorCodes.failed }, { status: 500 });
  }

  async function GET(request: Request): Promise<Response> {
    const unauthorized = authorizeRequest(request);

    if (unauthorized) {
      return unauthorized;
    }

    const params = new URL(request.url).searchParams;
    const id = params.get("id")?.trim();
    const upc = params.get("upc")?.trim();
    const q = params.get("q")?.trim();
    const limit = parseLimit(params.get("limit"));
    const includeOffMarket = params.get("includeOffMarket") === "true";
    const genericOnly =
      config.supportsGenericOnly === true &&
      params.get("genericOnly") === "true";
    const nutritionOnly =
      config.projectNutritionItem !== undefined &&
      params.get("nutritionOnly") === "true";
    const compact =
      !nutritionOnly &&
      config.projectCompactItem !== undefined &&
      params.get("compact") === "true";
    const startedAt = performance.now();

    try {
      if (id) {
        const item = await config.getById({
          id,
          includeOffMarket,
        });

        if (!item) {
          return json({ error: "not_found" }, { status: 404 });
        }

        return json({
          item: projectProductLabelItem(config, item, { compact, nutritionOnly }),
        });
      }

      if (upc) {
        const item = await config.getByUpc({
          upc,
          includeOffMarket,
        });

        if (!item) {
          return json({ error: "not_found" }, { status: 404 });
        }

        return json({
          item: projectProductLabelItem(config, item, { compact, nutritionOnly }),
        });
      }

      if (!q) {
        return json({ items: [] });
      }

      if (q.length > MAX_SEARCH_QUERY_LENGTH) {
        return json({ error: "invalid_query" }, { status: 400 });
      }

      const items = await lookupProductLabels(config, {
        genericOnly,
        includeOffMarket,
        limit,
        q,
      });

      return json({
        items: items.map((item) =>
          projectProductLabelItem(config, item, { compact, nutritionOnly })),
      });
    } catch (error) {
      return apiFailed(error, {
        ...(compact ? { compact: true } : {}),
        durationMs: roundedDurationMs(startedAt),
        genericOnly,
        includeOffMarket,
        limit,
        method: "GET",
        nutritionOnly,
        operation: id ? "id" : upc ? "upc" : "search",
        ...(q ? { queryLength: q.length } : {}),
      });
    }
  }

  async function POST(request: Request): Promise<Response> {
    const unauthorized = authorizeRequest(request);

    if (unauthorized) {
      return unauthorized;
    }

    const bodyText = await readBatchRequestText(request);
    if (bodyText === null) {
      return json({ error: "payload_too_large" }, { status: 413 });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return json({ error: "invalid_json" }, { status: 400 });
    }

    if (!isRecord(payload)) {
      return json({ error: "invalid_queries" }, { status: 400 });
    }

    const queries = parseBatchQueries(payload.queries);
    if (!queries) {
      return json({ error: "invalid_queries" }, { status: 400 });
    }

    const limit = parseLimit(
      typeof payload.limit === "string" || typeof payload.limit === "number"
        ? payload.limit
        : null,
    );
    const includeOffMarket = payload.includeOffMarket === true;
    const genericOnly =
      config.supportsGenericOnly === true &&
      payload.genericOnly === true;
    const nutritionOnly =
      config.projectNutritionItem !== undefined &&
      payload.nutritionOnly === true;
    const compact =
      !nutritionOnly &&
      config.projectCompactItem !== undefined &&
      payload.compact === true;
    const uniqueQueries = dedupeBatchQueries(queries);
    const startedAt = performance.now();

    try {
      const plans = uniqueQueries.map(q => resolveLabelLookupParams(q, config));
      // Food GTINs prefer a UPC match. Only misses enter the exact-ID query.
      const preferredUpcs = plans.flatMap(([first]) => first?.key === "upc" ? [first.value] : []);
      const upcs = new Map(await mapLimit(preferredUpcs, BATCH_SEARCH_CONCURRENCY, async upc =>
        [upc, await config.getByUpc({ upc, includeOffMarket })] as const));
      const ids = plans.flatMap(plan => {
        if (plan[0]?.key === "upc" && upcs.get(plan[0].value)) return [];
        return plan.filter(lookup => lookup.key === "id").map(lookup => lookup.value);
      });
      const exact = ids.length ? await config.getByIds({ ids, includeOffMarket }) : new Map<string, TItem>();
      const uniqueResults = await mapLimit(
        uniqueQueries,
        BATCH_SEARCH_CONCURRENCY,
        async (q) => ({
          query: q,
          items: await lookupProductLabels(config, {
            genericOnly,
            includeOffMarket,
            limit,
            q,
          }, { ids: exact, upcs }),
        }),
      );
      const resultByQuery = new Map(
        uniqueResults.map((result) => [result.query, result.items]),
      );
      const results = queries.map((query) => {
        const items = resultByQuery.get(query);

        if (!items) {
          throw new Error("missing batch query result");
        }

        return {
          query,
          items: items.map((item) =>
            projectProductLabelItem(config, item, { compact, nutritionOnly })),
        };
      });

      return json({
        ...(compact ? { compact: true } : {}),
        ...(genericOnly ? { genericOnly } : {}),
        includeOffMarket,
        limit,
        ...(nutritionOnly ? { nutritionOnly: true } : {}),
        results,
      });
    } catch (error) {
      return apiFailed(error, {
        batchConcurrency: BATCH_SEARCH_CONCURRENCY,
        ...(compact ? { compact: true } : {}),
        durationMs: roundedDurationMs(startedAt),
        genericOnly,
        includeOffMarket,
        limit,
        maxQueryLength: Math.max(...uniqueQueries.map((query) => query.length)),
        method: "POST",
        nutritionOnly,
        operation: "batch_search",
        queryCount: queries.length,
        uniqueQueryCount: uniqueQueries.length,
      });
    }
  }

  return { GET, POST };
}

function formatProductLabelsSafeLogErrorDetails(
  error: unknown,
  errorCode: string,
): Record<string, string> {
  const searchFailure = error instanceof ProductLabelsSearchFailureError
    ? error
    : null;
  const safeError = searchFailure ? searchFailure.cause : error;
  const details = formatHostedExecutionSafeLogErrorDetails(safeError, {
    code: errorCode,
  });
  const databaseErrorCode = readSafeDatabaseErrorCode(safeError);
  const cause = safeError instanceof Error ? safeError.cause : undefined;
  const causeDatabaseErrorCode = readSafeDatabaseErrorCode(cause);

  return {
    errorCode: details.errorCode,
    errorType: details.errorType,
    ...(searchFailure
      ? { failureStage: searchFailure.failureStage }
      : {}),
    ...(databaseErrorCode ? { databaseErrorCode } : {}),
    ...(details.errorCauseType
      ? { errorCauseType: details.errorCauseType }
      : {}),
    ...(causeDatabaseErrorCode ? { causeDatabaseErrorCode } : {}),
  };
}

function readSafeDatabaseErrorCode(error: unknown): string | null {
  if (!isRecord(error)) {
    return null;
  }
  const code = error.code;
  return typeof code === "string" && /^[A-Za-z0-9._:-]{1,64}$/u.test(code)
    ? code
    : null;
}

function roundedDurationMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

async function lookupProductLabels<TItem>(
  config: ProductLabelsRouteConfig<TItem>,
  input: {
    genericOnly: boolean;
    includeOffMarket: boolean;
    limit: number;
    q: string;
  },
  batch?: { ids: ReadonlyMap<string, TItem>; upcs: ReadonlyMap<string, TItem | null> },
): Promise<TItem[]> {
  const lookups = resolveLabelLookupParams(input.q, config);
  for (const lookup of lookups) {
    if (lookup.key === "id") {
      const item = batch ? batch.ids.get(lookup.value) : await config.getById({
        id: lookup.value,
        includeOffMarket: input.includeOffMarket,
      });

      if (item) {
        return [item];
      }

      continue;
    }

    if (lookup.key === "upc") {
      const item = batch?.upcs.has(lookup.value) ? batch.upcs.get(lookup.value) : await config.getByUpc({
        upc: lookup.value,
        includeOffMarket: input.includeOffMarket,
      });

      if (item) {
        return [item];
      }

      continue;
    }

    return await config.search({
      ...(input.genericOnly ? { genericOnly: true } : {}),
      includeOffMarket: input.includeOffMarket,
      limit: input.limit,
      q: lookup.value,
    });
  }

  return [];
}

function projectProductLabelItem<TItem>(
  config: ProductLabelsRouteConfig<TItem>,
  item: TItem,
  options: { compact: boolean; nutritionOnly: boolean },
): unknown {
  if (options.nutritionOnly && config.projectNutritionItem) {
    return config.projectNutritionItem(item);
  }
  if (options.compact && config.projectCompactItem) {
    return config.projectCompactItem(item);
  }
  return item;
}

function resolveLabelLookupParams<TItem>(
  q: string,
  config: ProductLabelsRouteConfig<TItem>,
): ProductLabelsLookupParam[] {
  const trimmed = q.trim();
  const digits = trimmed.replace(/\D/gu, "");

  if (/^[a-z][a-z0-9_-]*:\S+$/u.test(trimmed)) {
    return [{ key: "id", value: trimmed }, { key: "q", value: trimmed }];
  }

  if (/^\d+$/u.test(trimmed)) {
    const exactId = config.numericExactIdPrefix
      ? `${config.numericExactIdPrefix}${digits}`
      : digits;

    if (!GTIN_LENGTHS.has(digits.length)) {
      return [{ key: "id", value: exactId }, { key: "q", value: trimmed }];
    }

    if (config.bareGtinQueryPriority === "upc") {
      return [
        { key: "upc", value: digits },
        { key: "id", value: exactId },
        { key: "q", value: trimmed },
      ];
    }

    return [
      { key: "id", value: exactId },
      { key: "upc", value: digits },
      { key: "q", value: trimmed },
    ];
  }

  if (/^[\d\s().-]+$/u.test(trimmed) && GTIN_LENGTHS.has(digits.length)) {
    return [{ key: "upc", value: digits }, { key: "q", value: trimmed }];
  }

  return [{ key: "q", value: trimmed }];
}

function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("cache-control", "no-store");

  return Response.json(data, {
    ...init,
    headers,
  });
}

function getBearerToken(request: Request): string {
  const authorization = request.headers.get("authorization") ?? "";

  if (authorization.toLowerCase().startsWith("bearer ")) {
    return authorization.slice("bearer ".length).trim();
  }

  return "";
}

function safeEqual(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);

  return aBuffer.length === bBuffer.length && timingSafeEqual(aBuffer, bBuffer);
}

function requireApiKey(request: Request): Response | null {
  const expected = process.env[DATA_API_KEY_ENV]?.trim();

  if (!expected) {
    throw new Error(`${DATA_API_KEY_ENV} is required`);
  }

  const received = getBearerToken(request);

  if (!received || !safeEqual(received, expected)) {
    return json({ error: "unauthorized" }, { status: 401 });
  }

  return null;
}

function parseLimit(value: string | number | null | undefined): number {
  const parsed = Number(value ?? DEFAULT_PRODUCT_LABELS_LIMIT);

  if (!Number.isFinite(parsed)) {
    return DEFAULT_PRODUCT_LABELS_LIMIT;
  }

  return Math.min(Math.max(Math.floor(parsed), 1), MAX_PRODUCT_LABELS_LIMIT);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBatchQueries(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_BATCH_QUERIES) {
    return null;
  }

  const queries: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      return null;
    }

    const query = item.trim();
    if (!query || query.length > MAX_SEARCH_QUERY_LENGTH) {
      return null;
    }

    queries.push(query);
  }

  return queries;
}

function dedupeBatchQueries(queries: string[]): string[] {
  const seen = new Set<string>();
  const uniqueQueries: string[] = [];

  for (const query of queries) {
    if (!seen.has(query)) {
      seen.add(query);
      uniqueQueries.push(query);
    }
  }

  return uniqueQueries;
}

async function mapLimit<TInput, TOutput>(
  inputs: TInput[],
  limit: number,
  mapper: (input: TInput, index: number) => Promise<TOutput>,
): Promise<TOutput[]> {
  const results = new Array<TOutput>(inputs.length);
  const workerCount = Math.min(Math.max(Math.floor(limit), 1), inputs.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;

      if (index >= inputs.length) {
        return;
      }

      results[index] = await mapper(inputs[index]!, index);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return results;
}

async function readBatchRequestText(request: Request): Promise<string | null> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_BATCH_BODY_BYTES) {
      return null;
    }
  }

  if (!request.body) {
    return "";
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      totalBytes += value.byteLength;
      if (totalBytes > MAX_BATCH_BODY_BYTES) {
        await reader.cancel();
        return null;
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(bytes);
}
