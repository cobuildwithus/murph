import type { QueryProjectionStatus } from "../query-projection-types.ts";
import { manifestForSection, type QuerySourceManifestEntry } from "../vault-source.ts";
import {
  QUERY_PROJECTION_CERTIFICATE_KEY,
  QUERY_PROJECTION_SCHEMA_ID,
  TENTATIVE_CERTIFICATE_PREFIX,
  QUERY_PROJECTION_SECTION_NAMES,
  countRows,
  emptyQueryProjectionStatus,
  isCurrentQueryProjectionSection,
  openQueryProjectionSection,
  readMeta,
  type DatabaseSync,
  type QueryProjectionLocation,
  type QueryProjectionSection,
} from "./schema.ts";

/** The caller owns the handle to this immutable generation. An absent,
 * unsupported or unreadable certificate is a cache miss. */
export function openCertifiedSection(location: QueryProjectionLocation, section: QueryProjectionSection) {
  let database: DatabaseSync | undefined;
  try {
    database = openQueryProjectionSection(location, section);
    if (isCurrentQueryProjectionSection(database)) {
      const certificate = readMeta(database, QUERY_PROJECTION_CERTIFICATE_KEY);
      if (certificate?.startsWith(TENTATIVE_CERTIFICATE_PREFIX)) {
        return { database, tentative: true, certificate: certificate.slice(TENTATIVE_CERTIFICATE_PREFIX.length) };
      }
      return { database, tentative: false, certificate };
    }
  } catch {
    // A failed open or metadata read is repaired by the publisher.
  }
  database?.close();
  return null;
}

export function sectionCertificate(manifest: readonly QuerySourceManifestEntry[], section: QueryProjectionSection) {
  return encodeSourceManifest(manifestForSection(manifest, section));
}

/** Read counts and certificates from the same file generation, once per section. */
export function readProjectionStatus(
  location: QueryProjectionLocation,
  currentManifest: readonly QuerySourceManifestEntry[],
  locked = false,
  options: { allowTentativeFresh?: boolean } = {},
): QueryProjectionStatus {
  return readProjectionStatusWithTentative(location, currentManifest, locked, options).status;
}

export function readProjectionStatusWithTentative(
  location: QueryProjectionLocation,
  currentManifest: readonly QuerySourceManifestEntry[],
  locked = false,
  options: { allowTentativeFresh?: boolean } = {},
): { status: QueryProjectionStatus; tentativeEntities: boolean } {
  const allowTentativeFresh = options.allowTentativeFresh ?? locked;
  const status = emptyQueryProjectionStatus();
  status.fresh = true;
  let tentativeEntities = false;
  for (const section of QUERY_PROJECTION_SECTION_NAMES) {
    const opened = openCertifiedSection(location, section);
    if (!opened) {
      status.fresh = false;
      continue;
    }
    try {
      status.exists = true;
      status.schemaVersion = QUERY_PROJECTION_SCHEMA_ID;
      const matches = opened.certificate === sectionCertificate(currentManifest, section);
      if (opened.tentative) {
        if (!allowTentativeFresh) status.fresh = false;
        if (!locked) {
          if (section === "entities") tentativeEntities = true;
          continue;
        }
        if (!matches) {
          status.fresh = false;
          continue;
        }
      } else if (!matches) {
        status.fresh = false;
      }
      if (section === "entities") {
        status.builtAt = readMeta(opened.database, "built_at");
        status.entityCount = countRows(opened.database, "query_entities");
        status.searchDocumentCount = countRows(opened.database, "query_search_document");
      }
    } catch {
      status.fresh = false;
    } finally {
      opened.database.close();
    }
  }
  return { status, tentativeEntities };
}

export function readSectionFreshness(
  location: QueryProjectionLocation,
  section: QueryProjectionSection,
  certificate: string,
): "fresh" | "tentative" | "stale" {
  const opened = openCertifiedSection(location, section);
  if (!opened) return "stale";
  try {
    if (opened.certificate !== certificate) return "stale";
    return opened.tentative ? "tentative" : "fresh";
  } finally {
    opened.database.close();
  }
}

export function readFreshQueryProjectionSections(
  location: QueryProjectionLocation,
  manifest: readonly QuerySourceManifestEntry[],
): ReadonlySet<QueryProjectionSection> {
  return new Set(QUERY_PROJECTION_SECTION_NAMES.filter(section =>
    readSectionFreshness(location, section, sectionCertificate(manifest, section)) === "fresh"));
}

export function encodeSourceManifest(manifest: readonly QuerySourceManifestEntry[]): string {
  return JSON.stringify(manifest.map(({ relativePath, sizeBytes, mtimeMs }) =>
    [relativePath, sizeBytes, mtimeMs]));
}
