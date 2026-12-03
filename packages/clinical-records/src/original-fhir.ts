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
