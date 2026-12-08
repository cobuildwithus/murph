/** Proof-only JSON representation. Import mapping still uses the ordinary FHIR decoder. */
type Value = null | boolean | string | { numericToken: string } | Map<string, Value> | Value[];

function readOriginalJson(text: string): Value {
  const token = /\s*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[[\]{}:,])/gy;
  let position = 0;
  function next() {
    token.lastIndex = position;
    const match = token.exec(text);
    if (!match) throw new Error("Invalid evidence JSON");
    position = token.lastIndex;
    return match[1]!;
  }
  function value(first: string, depth: number): Value {
    if (depth > 80) throw new Error("Evidence nesting exceeds limit");
    if (first === "{") {
      const result = new Map<string, Value>();
      let key = next();
      if (key === "}") return result;
      for (;;) {
        if (!key.startsWith('"') || next() !== ":") throw new Error("Invalid evidence object");
        const name: string = JSON.parse(key);
        if (result.has(name)) throw new Error("Ambiguous evidence object");
        result.set(name, value(next(), depth + 1));
        const delimiter = next();
        if (delimiter === "}") return result;
        if (delimiter !== ",") throw new Error("Invalid evidence object");
        key = next();
      }
    }
    if (first === "[") {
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
    if (/^[-\d]/u.test(first)) return { numericToken: first };
    if (first.startsWith('"') || ["true", "false", "null"].includes(first)) return JSON.parse(first);
    throw new Error("Invalid evidence value");
  }
  const result = value(next(), 0);
  if (text.slice(position).trim()) throw new Error("Invalid trailing evidence");
  return result;
}

function canonical(value: Value): string {
  if (value instanceof Map) {
    return "{" + [...value.keys()].sort().map(key => JSON.stringify(key) + ":" + canonical(value.get(key)!)).join(",") + "}";
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") return value.numericToken;
  return JSON.stringify(value);
}

/** A unique complete resource, with every original numeric lexeme and every array position retained. */
export function indexOriginalClinicalResources(text: string): ReadonlyMap<string, string | null> {
  const index = new Map<string, string | null>();
  let root: Value;
  try { root = readOriginalJson(text); } catch { return index; }
  const entries = root instanceof Map && root.get("resourceType") === "Bundle" ? root.get("entry") : undefined;
  const resources = Array.isArray(entries) ? entries.map(entry => entry instanceof Map ? entry.get("resource") : null)
    : Array.isArray(root) ? root : [root];
  for (const resource of resources) {
    if (!(resource instanceof Map)) continue;
    const type = resource.get("resourceType");
    const id = resource.get("id");
    if (typeof type !== "string" || typeof id !== "string") continue;
    const key = type + "/" + id;
    index.set(key, index.has(key) ? null : canonical(resource));
  }
  return index;
}

/**
 * Compare admitted search pages across retrievals without changing stored bytes.
 * Keep resource metadata, original number tokens, entry order and Bundle extensions.
 * Opaque entry URLs can associate included resources, so keep them when referenced.
 */
export function clinicalSearchPageComparison(text: string): string {
  const root = readOriginalJson(text);
  if (!(root instanceof Map) || root.get("resourceType") !== "Bundle" || root.get("type") !== "searchset") {
    return canonical(root);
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
  return canonical(root);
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

const isSearchOutcome = (entry: Map<string, Value>, resource: Map<string, Value>) => {
  const search = entry.get("search");
  return resource.get("resourceType") === "OperationOutcome" && search instanceof Map && search.get("mode") === "outcome";
};

function resourceIdentity(resource: Map<string, Value>): string | undefined {
  const id = resource.get("id");
  const type = resource.get("resourceType");
  return typeof id === "string" && id && typeof type === "string" && type ? JSON.stringify([type, id]) : undefined;
}
