import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import { isAthenaProductionBase } from "../src/lib/clinical-records/athena-policy";
import type { AthenaDirectoryRow, AthenaSite } from "../src/lib/clinical-records/athena-directory-snapshot";

const SOURCE_URL = "https://service-base-urls.api.fhir.athena.io/athena-fhir-service-base-urls.json";
const GLOBAL_BASE = "https://api.platform.athenahealth.com/fhir/r4";
const MAX_BYTES = 256 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid FHIR directory object.");
  return value as Record<string, unknown>;
}

function display(value: unknown, limit: number): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, limit) : "";
}

function siteFor(address: unknown): AthenaSite {
  const a = record(address);
  const lines = Array.isArray(a.line) ? a.line.slice(0, 4).map(v => display(v, 180)).filter(Boolean) : [];
  return [display(a.city, 120), display(a.state, 80), display(a.postalCode, 24), lines];
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

type Resource = Record<string, unknown>;
type OrganizationsByBase = Map<string, Map<string, Set<string>>>;

function readBundle(bytes: Buffer) {
  if (!bytes.length || bytes.length > MAX_BYTES) throw new Error("athenahealth directory exceeds input bounds.");
  const bundle = record(JSON.parse(bytes.toString("utf8")));
  if (bundle.resourceType !== "Bundle" || bundle.type !== "collection" || !Array.isArray(bundle.entry)
    || bundle.entry.length > 300_000 || typeof bundle.timestamp !== "string" || !Number.isFinite(Date.parse(bundle.timestamp))) {
    throw new Error("Invalid athenahealth service base URL bundle.");
  }
  return { resources: bundle.entry.map(e => record(record(e).resource)), publishedAt: bundle.timestamp };
}

function endpointDirectory(resources: readonly Resource[]) {
  const endpoints = new Map<string, string | null>();
  for (const r of resources) {
    if (r.resourceType !== "Endpoint") continue;
    if (typeof r.id !== "string" || endpoints.has(r.id)) throw new Error("Invalid or duplicate athenahealth endpoint id.");
    let address = null;
    if (r.status === "active" && record(r.connectionType).code === "hl7-fhir-rest" && r.address !== GLOBAL_BASE) {
      if (typeof r.address !== "string" || !isAthenaProductionBase(r.address)) throw new Error("Unexpected athenahealth endpoint form.");
      address = r.address;
    }
    endpoints.set(r.id, address);
  }
  return endpoints;
}

function addSites(sites: Set<string>, addresses: unknown) {
  if (!Array.isArray(addresses)) return;
  for (const address of addresses) {
    const site = siteFor(address);
    if (site[0] || site[1] || site[2] || site[3].length) sites.add(JSON.stringify(site));
  }
}

function addOrganization(portals: OrganizationsByBase, r: Resource, endpoints: ReadonlyMap<string, string | null>) {
  const name = display(r.name, 160);
  if (!name || !Array.isArray(r.endpoint)) throw new Error("Invalid athenahealth directory organization.");
  for (const e of r.endpoint) {
    const reference = record(e).reference;
    const id = typeof reference === "string" && /^Endpoint\/[^/]+$/u.test(reference) ? reference.slice(9) : "";
    const base = endpoints.get(id);
    if (base === undefined) throw new Error("Unresolved athenahealth endpoint reference.");
    if (!base) continue;
    const orgs = portals.get(base) ?? new Map<string, Set<string>>();
    const sites = orgs.get(name) ?? new Set<string>();
    addSites(sites, r.address);
    orgs.set(name, sites);
    portals.set(base, orgs);
  }
}

function directoryRows(resources: readonly Resource[]): AthenaDirectoryRow[] {
  const endpoints = endpointDirectory(resources);
  const portals: OrganizationsByBase = new Map();
  for (const r of resources) {
    if (r.resourceType === "Organization" && r.active !== false) addOrganization(portals, r, endpoints);
  }
  return [...portals].sort(([a], [b]) => compare(a, b)).map(([base, organizations]) => {
    // Use the organization with the broadest published site coverage as the default display name.
    const sorted = [...organizations].sort(([a, as], [b, bs]) => bs.size - as.size || compare(a, b));
    return [base, sorted.map(([name, sites]) => [name, [...sites].sort(compare).map(s => JSON.parse(s) as AthenaSite)])];
  });
}

/** Import only FHIR Endpoint addresses explicitly referenced by the published Organizations. */
export function buildAthenaDirectoryArtifact(bytes: Buffer) {
  const { publishedAt, resources } = readBundle(bytes);
  const rows = directoryRows(resources);
  if (!rows.length) throw new Error("No practice-specific athenahealth endpoints found.");
  return {
    schema: "murph.athena-directory.v1",
    sourceUrl: SOURCE_URL,
    publishedAt,
    sourceSha256: createHash("sha256").update(bytes).digest("hex"),
    entryCount: rows.length,
    rowsGzip: gzipSync(JSON.stringify(rows), { level: 9 }).toString("base64"),
  };
}

async function main() {
  const [inputFile, outputFile] = process.argv.slice(2);
  if (!inputFile || !outputFile) throw new Error(`Supply the bundle downloaded from ${SOURCE_URL} and an artifact destination.`);
  const info = await stat(inputFile);
  if (!info.isFile() || info.size > MAX_BYTES) throw new Error("Invalid athenahealth source file size.");
  const artifact = buildAthenaDirectoryArtifact(await readFile(inputFile));
  await writeFile(outputFile, `${JSON.stringify(artifact)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
