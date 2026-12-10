import { isWritableIsoDateTime } from "@murphai/contracts";

/** Proof-only JSON representation. Import mapping still uses the ordinary FHIR decoder. */
type Value =
  | null
  | boolean
  | string
  | { numericToken: string }
  | { sentinel: "retrieval-date-end" }
  | { unsupported: true }
  | Map<string, Value>
  | Value[];

export interface ClinicalComparisonOptions {
  /** Retrieval batch `manifest.fetchedAt` ISO timestamp. */
  fetchedAt?: string;
  /** Attested clinical source system (e.g. `"epic-fhir"`). */
  sourceSystem?: string;
}

export interface ObservedSmokingEnd {
  /** Bare `YYYY-MM-DD` `effectivePeriod.end` last observed for this resource. */
  end: string;
  /** Retrieval batch `fetchedAt` ISO timestamp when `end` was observed. */
  fetchedAt: string;
}

export interface EpicSmokingPeriodEndStamp {
  /** Bare `YYYY-MM-DD` `effectivePeriod.end` value. */
  end: string;
  /** UTC midnight ms of `effectivePeriod.end`. */
  endMs: number;
  /** Parsed `fetchedAt` epoch ms. */
  fetchedAtMs: number;
  /** Exact start offset of the 10-char `YYYY-MM-DD` string inside the parsed JSON text (excluding quotes), when available. */
  valueStart?: number;
  /** Exact end offset of the 10-char `YYYY-MM-DD` string inside the parsed JSON text (excluding quotes), when available. */
  valueEnd?: number;
}

export interface ClinicalComparisonResource {
  /** Lossless canonical JSON tokens (excluding `meta` when requested), preserving raw numeric tokens. */
  exact: string;
  /** Present only for attested Epic retrieval-dated `social-history` Smoking Status (`LOINC 72166-2`) observations with an eligible bare `effectivePeriod.end`. */
  epicSmokingPeriodEnd?: {
    template: string;
    end: string;
    endMs: number;
    fetchedAtMs: number;
  };
}

interface ParsedFetchedInstant {
  ms: number;
  utcDateMs: number;
}

const BARE_CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const LEADING_CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/u;
const OBSERVATION_CATEGORY_SYSTEM = "http://terminology.hl7.org/CodeSystem/observation-category";
const LOINC_SYSTEM = "http://loinc.org";
const SMOKING_STATUS_LOINC_CODE = "72166-2";
const EPIC_SOURCE_SYSTEM = "epic-fhir";
const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

function readOriginalJson(
  text: string,
  options?: {
    endSpans?: WeakMap<Map<string, Value>, { rawStart: number; rawEnd: number }>;
    allowOverNestedSkip?: boolean;
  },
): Value {
  const token = /\s*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[[\]{}:,])/gy;
  const endSpans = options?.endSpans;
  const allowOverNestedSkip = options?.allowOverNestedSkip === true;
  let position = 0;
  let lastStart = 0;
  let lastEnd = 0;
  function next() {
    token.lastIndex = position;
    const match = token.exec(text);
    if (!match) throw new Error("Invalid evidence JSON");
    position = token.lastIndex;
    const raw = match[1]!;
    lastStart = position - raw.length;
    lastEnd = position;
    return raw;
  }
  function skipBalanced(opener: "{" | "["): { unsupported: true } {
    const stack: string[] = [opener === "{" ? "}" : "]"];
    while (stack.length > 0) {
      const tok = next();
      if (tok === "{") stack.push("}");
      else if (tok === "[") stack.push("]");
      else if (tok === "}" || tok === "]") {
        if (stack.pop() !== tok) throw new Error("Invalid evidence structure");
      }
    }
    return { unsupported: true };
  }
  function readObject(depth: number): Map<string, Value> {
    const result = new Map<string, Value>();
    let key = next();
    if (key === "}") return result;
    for (;;) {
      if (!key.startsWith('"') || next() !== ":") throw new Error("Invalid evidence object");
      const name: string = JSON.parse(key);
      if (result.has(name)) throw new Error("Ambiguous evidence object");
      const valueToken = next();
      const rawStart = lastStart;
      const rawEnd = lastEnd;
      const parsedValue = value(valueToken, depth + 1);
      result.set(name, parsedValue);
      if (endSpans && name === "end" && typeof parsedValue === "string") {
        endSpans.set(result, { rawStart, rawEnd });
      }
      const delimiter = next();
      if (delimiter === "}") return result;
      if (delimiter !== ",") throw new Error("Invalid evidence object");
      key = next();
    }
  }
  function readArray(depth: number): Value[] {
    const result: Value[] = [];
    let item = next();
    if (item === "]") return result;
    for (;;) {
      result.push(value(item, depth + 1));
      const delimiter = next();
      if (delimiter === "]") return result;
      if (delimiter !== ",") throw new Error("Invalid evidence array");
      item = next();
    }
  }
  function value(first: string, depth: number): Value {
    if (depth > 80) {
      if (allowOverNestedSkip && (first === "{" || first === "[")) return skipBalanced(first);
      throw new Error("Evidence nesting exceeds limit");
    }
    if (first === "{") return readObject(depth);
    if (first === "[") return readArray(depth);
    if (/^[-\d]/u.test(first)) return { numericToken: first };
    if (first.startsWith('"') || ["true", "false", "null"].includes(first)) return JSON.parse(first);
    throw new Error("Invalid evidence value");
  }
  const result = value(next(), 0);
  if (text.slice(position).trim()) throw new Error("Invalid trailing evidence");
  return result;
}

function containsUnsupportedValue(value: Value): boolean {
  if (value instanceof Map) {
    for (const child of value.values()) {
      if (containsUnsupportedValue(child)) return true;
    }
    return false;
  }
  if (Array.isArray(value)) return value.some(containsUnsupportedValue);
  return value !== null && typeof value === "object" && "unsupported" in value;
}

function canonical(value: Value): string {
  if (value instanceof Map) {
    return "{" + [...value.keys()].sort().map(key => JSON.stringify(key) + ":" + canonical(value.get(key)!)).join(",") + "}";
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    if ("unsupported" in value) throw new Error("Unsupported evidence value");
    return "sentinel" in value ? `<${value.sentinel}>` : value.numericToken;
  }
  return JSON.stringify(value);
}

/** Exact UTC midnight ms for a Gregorian YYYY-MM-DD without Date.UTC's 0..99 year remapping. */
function calendarDateUtcMs(year: number, month: number, day: number): number | null {
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return date.getTime();
}

function parseBareCalendarDateUtcMs(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const match = BARE_CALENDAR_DATE.exec(text);
  if (!match) return null;
  return calendarDateUtcMs(Number(match[1]), Number(match[2]), Number(match[3]));
}

/** Stated calendar date of a FHIR date (`YYYY-MM-DD`) or ISO dateTime (`YYYY-MM-DDT...`), preserving its stated local date. */
function parseStatedCalendarDateUtcMs(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const bare = parseBareCalendarDateUtcMs(text);
  if (bare !== null) return bare;
  if (!isWritableIsoDateTime(text)) return null;
  const match = LEADING_CALENDAR_DATE.exec(text);
  if (!match) return null;
  return calendarDateUtcMs(Number(match[1]), Number(match[2]), Number(match[3]));
}

function parseFetchedInstant(options?: ClinicalComparisonOptions): ParsedFetchedInstant | null {
  if (options?.sourceSystem !== EPIC_SOURCE_SYSTEM) return null;
  const fetchedAt = options.fetchedAt;
  if (typeof fetchedAt !== "string" || !isWritableIsoDateTime(fetchedAt)) return null;
  const ms = Date.parse(fetchedAt);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const utcDateMs = calendarDateUtcMs(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
  return utcDateMs === null ? null : { ms, utcDateMs };
}

function conceptHasCoding(
  concept: Value | undefined,
  predicate: (system: Value | undefined, code: Value | undefined) => boolean,
): boolean {
  if (!(concept instanceof Map)) return false;
  const coding = concept.get("coding");
  if (!Array.isArray(coding)) return false;
  return coding.some((entry) => entry instanceof Map && predicate(entry.get("system"), entry.get("code")));
}

function isSocialHistorySmokingStatus(resource: Map<string, Value>): boolean {
  const category = resource.get("category");
  if (!Array.isArray(category)) return false;
  const hasSocialHistory = category.some((concept) =>
    conceptHasCoding(concept, (system, code) =>
      system === OBSERVATION_CATEGORY_SYSTEM && code === "social-history",
    ),
  );
  if (!hasSocialHistory) return false;
  return conceptHasCoding(
    resource.get("code"),
    (system, code) => system === LOINC_SYSTEM && code === SMOKING_STATUS_LOINC_CODE,
  );
}

function hasDisallowedObservationMeta(resource: Map<string, Value>, forbidMeta: boolean): boolean {
  const meta = resource.get("meta");
  if (meta === undefined) return false;
  return forbidMeta || !(meta instanceof Map) || meta.has("lastUpdated");
}

function readStampSpan(
  period: Map<string, Value>,
  end: string,
  options?: { text?: string; endSpans?: WeakMap<Map<string, Value>, { rawStart: number; rawEnd: number }> },
): { valueStart: number; valueEnd: number } | null | undefined {
  const span = options?.endSpans?.get(period);
  if (!span || options?.text === undefined) return undefined;
  return options.text.slice(span.rawStart, span.rawEnd) === JSON.stringify(end)
    ? { valueStart: span.rawStart + 1, valueEnd: span.rawEnd - 1 }
    : null;
}

/**
 * Epic synthesizes `effectivePeriod.end` as the retrieval local calendar date
 * (`YYYY-MM-DD`) on open-ended retrieval-dated `social-history` Smoking Status
 * (`LOINC 72166-2`) observations. Require attested `epic-fhir` provenance,
 * absent `meta.lastUpdated`, explicit `observation-category` + LOINC `72166-2`
 * codings, a bare calendar `end` strictly after `start`'s stated calendar date,
 * and `end` within +/-1 calendar day of `fetchedAt`'s UTC date.
 */
function readEpicSmokingPeriodEndStamp(
  resource: Map<string, Value>,
  fetched: ParsedFetchedInstant | null,
  options?: { forbidMeta?: boolean; text?: string; endSpans?: WeakMap<Map<string, Value>, { rawStart: number; rawEnd: number }> },
): EpicSmokingPeriodEndStamp | null {
  if (fetched === null || resource.get("resourceType") !== "Observation") return null;
  if (hasDisallowedObservationMeta(resource, options?.forbidMeta === true)) return null;
  if (!isSocialHistorySmokingStatus(resource)) return null;
  const period = resource.get("effectivePeriod");
  if (!(period instanceof Map)) return null;
  const end = period.get("end");
  const startMs = parseStatedCalendarDateUtcMs(period.get("start"));
  const endMs = parseBareCalendarDateUtcMs(end);
  if (typeof end !== "string" || startMs === null || endMs === null || endMs <= startMs) return null;
  if (Math.abs(endMs - fetched.utcDateMs) > ONE_DAY_MS) return null;
  const span = readStampSpan(period, end, options);
  if (span === null) return null;
  return { end, endMs, fetchedAtMs: fetched.ms, ...(span ?? {}) };
}

/**
 * Pairwise forward-only check for Epic retrieval-dated `effectivePeriod.end`
 * progression: the later retrieval must be strictly newer, `end` must move
 * strictly forward, and `end` progression must track elapsed wall-clock time
 * within one local-timezone day plus one DST hour.
 */
export function isEligibleEpicSmokingPeriodEndProgression(
  earlier: { endMs: number; fetchedAtMs: number },
  later: { endMs: number; fetchedAtMs: number },
): boolean {
  if (later.fetchedAtMs <= earlier.fetchedAtMs || later.endMs <= earlier.endMs) return false;
  const deltaEnd = later.endMs - earlier.endMs;
  const deltaFetched = later.fetchedAtMs - earlier.fetchedAtMs;
  return Math.abs(deltaEnd - deltaFetched) <= ONE_DAY_MS + ONE_HOUR_MS;
}

/** Compare two resource comparison records: exact equality always wins; Epic smoking-status stamps require strict forward progression. */
export function sameClinicalComparisonResource(
  earlier: ClinicalComparisonResource,
  later: ClinicalComparisonResource,
): boolean {
  if (earlier.exact === later.exact) return true;
  const a = earlier.epicSmokingPeriodEnd;
  const b = later.epicSmokingPeriodEnd;
  return a !== undefined && b !== undefined
    && a.template === b.template
    && isEligibleEpicSmokingPeriodEndProgression(a, b);
}

/** Build a lossless comparison record for one parsed resource map, optionally omitting `meta`. */
function buildComparisonResource(
  resource: Map<string, Value>,
  fetched: ParsedFetchedInstant | null,
  excludeMeta: boolean,
): ClinicalComparisonResource {
  const stamp = readEpicSmokingPeriodEndStamp(resource, fetched);
  const savedMeta = excludeMeta && resource.has("meta") ? resource.get("meta") : undefined;
  const hadMeta = excludeMeta && resource.has("meta");
  if (hadMeta) resource.delete("meta");
  const exact = canonical(resource);
  let epicSmokingPeriodEnd: ClinicalComparisonResource["epicSmokingPeriodEnd"];
  if (stamp) {
    const period = resource.get("effectivePeriod") as Map<string, Value>;
    const originalEnd = period.get("end")!;
    period.set("end", { sentinel: "retrieval-date-end" });
    epicSmokingPeriodEnd = {
      template: canonical(resource),
      end: stamp.end,
      endMs: stamp.endMs,
      fetchedAtMs: stamp.fetchedAtMs,
    };
    period.set("end", originalEnd);
  }
  if (hadMeta) resource.set("meta", savedMeta!);
  return epicSmokingPeriodEnd ? { exact, epicSmokingPeriodEnd } : { exact };
}

/** Extract the exact `YYYY-MM-DD` `effectivePeriod.end` stamp and character span from a provider observation source note JSON body. */
export function extractEpicSmokingPeriodEndStamp(
  jsonText: string,
  options: ClinicalComparisonOptions,
): EpicSmokingPeriodEndStamp | null {
  const fetched = parseFetchedInstant(options);
  if (fetched === null) return null;
  let root: Value;
  const endSpans = new WeakMap<Map<string, Value>, { rawStart: number; rawEnd: number }>();
  try {
    root = readOriginalJson(jsonText, { endSpans });
  } catch {
    return null;
  }
  if (!(root instanceof Map)) return null;
  return readEpicSmokingPeriodEndStamp(root, fetched, { forbidMeta: true, text: jsonText, endSpans });
}

function extractPageResources(root: Value): Value[] {
  const entries = root instanceof Map && root.get("resourceType") === "Bundle" ? root.get("entry") : undefined;
  return Array.isArray(entries)
    ? entries.map(entry => entry instanceof Map ? entry.get("resource") ?? null : null)
    : Array.isArray(root) ? root : [root];
}

/** A unique complete resource, with every original numeric lexeme and every array position retained as valid JSON. */
export function indexOriginalClinicalResources(text: string): ReadonlyMap<string, string | null> {
  const index = new Map<string, string | null>();
  let root: Value;
  try { root = readOriginalJson(text); } catch { return index; }
  for (const resource of extractPageResources(root)) {
    if (!(resource instanceof Map)) continue;
    const type = resource.get("resourceType");
    const id = resource.get("id");
    if (typeof type !== "string" || typeof id !== "string") continue;
    const key = type + "/" + id;
    index.set(key, index.has(key) ? null : canonical(resource));
  }
  return index;
}

/** Lossless comparison index for raw retirement and source keep proof (preserves exact numeric tokens; over-nested resources map to null without invalidating shallow siblings). */
export function indexClinicalResourcesForComparison(
  text: string,
  options?: ClinicalComparisonOptions & { excludeMeta?: boolean },
): ReadonlyMap<string, ClinicalComparisonResource | null> {
  const index = new Map<string, ClinicalComparisonResource | null>();
  let root: Value;
  try { root = readOriginalJson(text, { allowOverNestedSkip: true }); } catch { return index; }
  const fetched = parseFetchedInstant(options);
  const excludeMeta = options?.excludeMeta === true;
  for (const resource of extractPageResources(root)) {
    if (!(resource instanceof Map)) continue;
    const type = resource.get("resourceType");
    const id = resource.get("id");
    if (typeof type !== "string" || typeof id !== "string") continue;
    const key = type + "/" + id;
    if (index.has(key) || containsUnsupportedValue(resource)) {
      index.set(key, null);
    } else {
      index.set(key, buildComparisonResource(resource, fetched, excludeMeta));
    }
  }
  return index;
}

function normalizeSearchsetBundle(root: Value): void {
  if (!(root instanceof Map) || root.get("resourceType") !== "Bundle" || root.get("type") !== "searchset") {
    return;
  }
  root.delete("id");
  const meta = root.get("meta");
  if (meta instanceof Map) {
    meta.delete("lastUpdated");
    if (!meta.size) root.delete("meta");
  }
  const links = root.get("link");
  if (Array.isArray(links)) {
    const retained = links.filter(link => !(link instanceof Map && link.size === 2 && typeof link.get("url") === "string"
      && (link.get("relation") === "self" || link.get("relation") === "next")));
    if (retained.length) root.set("link", retained);
    else root.delete("link");
  }
  omitEphemeralEntryUrls(root);
}

/**
 * Compare admitted search pages across retrievals without changing stored bytes.
 * Keep resource metadata, original number tokens, entry order and Bundle extensions.
 * Opaque entry URLs can associate included resources, so keep them when referenced.
 */
export function clinicalSearchPageComparison(text: string): string {
  const root = readOriginalJson(text);
  normalizeSearchsetBundle(root);
  return canonical(root);
}

function matchesPriorObservedSmokingEnd(
  observed: ObservedSmokingEnd | undefined,
  current: EpicSmokingPeriodEndStamp,
): boolean {
  if (!observed) return true;
  const prevEndMs = parseBareCalendarDateUtcMs(observed.end);
  const prevFetched = parseFetchedInstant({ fetchedAt: observed.fetchedAt, sourceSystem: EPIC_SOURCE_SYSTEM });
  if (prevEndMs === null || prevFetched === null || current.fetchedAtMs <= prevFetched.ms) return false;
  if (current.endMs === prevEndMs) return true;
  return isEligibleEpicSmokingPeriodEndProgression({ endMs: prevEndMs, fetchedAtMs: prevFetched.ms }, current);
}

function applyPairwiseSmokingStamps(
  earlierResources: Value[],
  laterResources: Value[],
  earlierFetched: ParsedFetchedInstant,
  laterFetched: ParsedFetchedInstant,
  laterFetchedAt: string,
  observedSmokingEnds?: Readonly<Record<string, ObservedSmokingEnd>>,
): { normalizedAny: boolean; nextObserved?: Record<string, ObservedSmokingEnd> } {
  let normalizedAny = false;
  let nextObserved: Record<string, ObservedSmokingEnd> | undefined;
  for (let index = 0; index < earlierResources.length; index++) {
    const a = earlierResources[index];
    const b = laterResources[index];
    if (!(a instanceof Map) || !(b instanceof Map)) continue;
    const identity = resourceIdentity(a);
    if (!identity || identity !== resourceIdentity(b)) continue;
    const aStamp = readEpicSmokingPeriodEndStamp(a, earlierFetched);
    const bStamp = readEpicSmokingPeriodEndStamp(b, laterFetched);
    if (!aStamp || !bStamp || !isEligibleEpicSmokingPeriodEndProgression(aStamp, bStamp)) continue;
    if (!matchesPriorObservedSmokingEnd(observedSmokingEnds?.[identity], bStamp)) continue;
    (a.get("effectivePeriod") as Map<string, Value>).set("end", { sentinel: "retrieval-date-end" });
    (b.get("effectivePeriod") as Map<string, Value>).set("end", { sentinel: "retrieval-date-end" });
    normalizedAny = true;
    nextObserved ??= { ...(observedSmokingEnds ?? {}) };
    nextObserved[identity] = { end: bStamp.end, fetchedAt: laterFetchedAt };
  }
  return { normalizedAny, nextObserved };
}

/**
 * Pairwise search-page comparison across an earlier retained page and a later
 * retrieval. Exact canonical equality always succeeds unless a previously
 * elided Epic smoking-status stamp moved ahead of the stored page (preventing
 * an elided read from hiding a subsequent backward correction).
 */
export function compareClinicalSearchPage(
  earlier: { text: string; fetchedAt?: string; sourceSystem?: string },
  later: { text: string; fetchedAt?: string; sourceSystem?: string },
  observedSmokingEnds?: Readonly<Record<string, ObservedSmokingEnd>>,
): { matched: boolean; observedSmokingEnds?: Record<string, ObservedSmokingEnd> } {
  const earlierRoot = readOriginalJson(earlier.text);
  const laterRoot = readOriginalJson(later.text);
  normalizeSearchsetBundle(earlierRoot);
  normalizeSearchsetBundle(laterRoot);
  const hasPriorObserved = observedSmokingEnds !== undefined && Object.keys(observedSmokingEnds).length > 0;
  if (!hasPriorObserved && canonical(earlierRoot) === canonical(laterRoot)) {
    return { matched: true };
  }
  const earlierFetched = parseFetchedInstant(earlier);
  const laterFetched = parseFetchedInstant(later);
  if (earlierFetched === null || laterFetched === null || laterFetched.ms <= earlierFetched.ms) {
    return { matched: false };
  }
  const earlierResources = extractPageResources(earlierRoot);
  const laterResources = extractPageResources(laterRoot);
  if (earlierResources.length !== laterResources.length) return { matched: false };
  const { normalizedAny, nextObserved } = applyPairwiseSmokingStamps(
    earlierResources,
    laterResources,
    earlierFetched,
    laterFetched,
    later.fetchedAt!,
    observedSmokingEnds,
  );
  if (!normalizedAny) return { matched: false };
  return canonical(earlierRoot) === canonical(laterRoot)
    ? { matched: true, observedSmokingEnds: nextObserved }
    : { matched: false };
}

/** Boolean wrapper over `compareClinicalSearchPage` for callers without prior elided-stamp state. */
export function sameClinicalSearchPage(
  earlier: { text: string; fetchedAt?: string; sourceSystem?: string },
  later: { text: string; fetchedAt?: string; sourceSystem?: string },
): boolean {
  return compareClinicalSearchPage(earlier, later).matched;
}

// Only unreferenced, Bundle-local UUIDs on uniquely identified resources are incidental,
// and on a search outcome, which no import reads: Epic stamps a fresh one on every response.
// Other fullUrls can identify an issuer, an unidentified resource, or a cross-resource link.
function omitEphemeralEntryUrls(bundle: Map<string, Value>) {
  const entries = bundle.get("entry");
  if (!Array.isArray(entries)) return;
  if (!entries.some(entry => entry instanceof Map && entry.has("fullUrl"))) return;
  const uuid = /urn:uuid:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/giu;
  const mentions = new Map<string, number>();
  for (const [url] of canonical(bundle).matchAll(uuid)) {
    const key = url.toLowerCase();
    mentions.set(key, (mentions.get(key) ?? 0) + 1);
  }
  if (!mentions.size) return;
  const unreferenced = (entry: Map<string, Value>) => {
    const url = entry.get("fullUrl");
    return typeof url === "string" && mentions.get(url.toLowerCase()) === 1;
  };
  const identities = new Map<string, number>();
  const candidates = [];
  for (const entry of entries) {
    if (!(entry instanceof Map)) continue;
    const resource = entry.get("resource");
    if (!(resource instanceof Map)) continue;
    if (isSearchOutcome(entry, resource)) {
      if (unreferenced(entry)) entry.delete("fullUrl");
      continue;
    }
    const identity = resourceIdentity(resource);
    if (!identity) continue;
    identities.set(identity, (identities.get(identity) ?? 0) + 1);
    if (unreferenced(entry)) candidates.push({ entry, identity });
  }
  for (const { entry, identity } of candidates) {
    if (identities.get(identity) === 1) entry.delete("fullUrl");
  }
}

const isSearchOutcome = (entry: Map<string, Value>, resource: Map<string, Value>) =>
  resource.get("resourceType") === "OperationOutcome"
  && entry.get("search") instanceof Map && (entry.get("search") as Map<string, Value>).get("mode") === "outcome";

function resourceIdentity(resource: Map<string, Value>) {
  const type = resource.get("resourceType");
  const id = resource.get("id");
  return typeof type === "string" && typeof id === "string" ? type + "/" + id : null;
}
