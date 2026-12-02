// Downloads the three public CMS Provider Data Catalog CSV snapshots and the NPPES monthly
// archive used by import-cms-clinical-doctors.ts. Only official *.cms.gov HTTPS hosts are allowed.
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export interface CmsDatasetSpec {
  readonly key: "clinicians" | "affiliations" | "facilities";
  readonly datasetId: string;
  readonly filename: string;
  readonly maxBytes: number;
}

export const CMS_DATASET_SPECS: readonly CmsDatasetSpec[] = [
  { key: "clinicians", datasetId: "mj5m-pzi6", filename: "clinicians.csv", maxBytes: 2 * 1024 * 1024 * 1024 },
  { key: "affiliations", datasetId: "27ea-46a8", filename: "affiliations.csv", maxBytes: 1024 * 1024 * 1024 },
  { key: "facilities", datasetId: "xubh-q36u", filename: "facilities.csv", maxBytes: 128 * 1024 * 1024 },
];

const METASTORE_BASE = "https://data.cms.gov/provider-data/api/1/metastore/schemas/dataset/items/";
const NPPES_FILES_PAGE = "https://download.cms.gov/nppes/NPI_Files.html";
const NPPES_MAX_BYTES = 3 * 1024 * 1024 * 1024;
const METADATA_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export function assertCmsDownloadUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Invalid CMS dataset download URL.");
  }
  const host = url.hostname.toLowerCase();
  const allowedHost = host === "data.cms.gov" || host.endsWith(".cms.gov");
  if (url.protocol !== "https:" || !allowedHost || url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error(`Refusing non-CMS download URL host: ${host || "unknown"}`);
  }
  return url;
}

export interface CmsDatasetDownload {
  readonly key: CmsDatasetSpec["key"];
  readonly datasetId: string;
  readonly filename: string;
  readonly downloadUrl: string;
  readonly modified: string | null;
  readonly maxBytes: number;
}

export function resolveCmsDatasetDownload(spec: CmsDatasetSpec, payload: unknown): CmsDatasetDownload {
  if (!payload || typeof payload !== "object") {
    throw new Error(`Invalid CMS metastore payload for ${spec.datasetId}.`);
  }
  const record = payload as { modified?: unknown; distribution?: unknown };
  const distributions = Array.isArray(record.distribution) ? record.distribution : [];
  const csvDist = distributions.find((item): item is { downloadURL?: unknown; mediaType?: unknown } =>
    Boolean(item && typeof item === "object" && typeof (item as { downloadURL?: unknown }).downloadURL === "string"),
  );
  if (!csvDist || typeof csvDist.downloadURL !== "string") {
    throw new Error(`CMS dataset ${spec.datasetId} has no downloadable CSV distribution.`);
  }
  const url = assertCmsDownloadUrl(csvDist.downloadURL);
  return {
    key: spec.key,
    datasetId: spec.datasetId,
    filename: spec.filename,
    downloadUrl: url.href,
    modified: typeof record.modified === "string" ? record.modified : null,
    maxBytes: spec.maxBytes,
  };
}

async function fetchDatasetMetadata(spec: CmsDatasetSpec): Promise<CmsDatasetDownload> {
  const response = await fetch(`${METASTORE_BASE}${spec.datasetId}`, {
    headers: { Accept: "application/json", "User-Agent": "murph-clinical-doctor-sync/1.0" },
    redirect: "error",
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`CMS metastore request for ${spec.datasetId} failed with HTTP ${response.status}.`);
  }
  return resolveCmsDatasetDownload(spec, await response.json());
}

/** The one monthly full NPPES archive the files page links (not a weekly update or a deactivation report). */
export function resolveNppesMonthlyUrl(html: string, pageUrl = NPPES_FILES_PAGE): string {
  const links = [...new Set([...html.matchAll(/href\s*=\s*(["'])([^"']*NPPES_Data_Dissemination_[A-Za-z]+_\d{4}_V2\.zip)\1/giu)].map(match => match[2]!))];
  if (links.length !== 1) throw new Error(`Expected one NPPES monthly archive link, found ${links.length}.`);
  return assertCmsDownloadUrl(new URL(links[0]!, pageUrl).href).href;
}

async function fetchNppesMonthlyDownload(): Promise<Pick<CmsDatasetDownload, "datasetId" | "downloadUrl" | "maxBytes">> {
  const response = await fetch(NPPES_FILES_PAGE, {
    headers: { "User-Agent": "murph-clinical-doctor-sync/1.0" }, redirect: "error", signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`NPPES files page request failed with HTTP ${response.status}.`);
  return { datasetId: "nppes-monthly", downloadUrl: resolveNppesMonthlyUrl(await response.text()), maxBytes: NPPES_MAX_BYTES };
}

async function streamToFile(download: Pick<CmsDatasetDownload, "datasetId" | "downloadUrl" | "maxBytes">, destPath: string): Promise<number> {
  const response = await fetch(download.downloadUrl, {
    headers: { "User-Agent": "murph-clinical-doctor-sync/1.0" },
    redirect: "follow",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new Error(`CMS CSV download for ${download.datasetId} failed with HTTP ${response.status}.`);
  }
  assertCmsDownloadUrl(response.url);

  const partPath = `${destPath}.part`;
  let bytes = 0;
  try {
    const reader = response.body.getReader();
    const bounded = new Readable({
      async read() {
        try {
          const { done, value } = await reader.read();
          if (done) {
            this.push(null);
            return;
          }
          bytes += value.byteLength;
          if (bytes > download.maxBytes) {
            await reader.cancel();
            this.destroy(new Error(`CMS dataset ${download.datasetId} exceeded size limit (${download.maxBytes} bytes).`));
            return;
          }
          this.push(value);
        } catch (error) {
          this.destroy(error instanceof Error ? error : new Error("CMS download stream failed."));
        }
      },
    });
    await pipeline(bounded, createWriteStream(partPath));
    await rename(partPath, destPath);
    return bytes;
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function fetchCmsDoctorDatasets(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { "out-dir": { type: "string" } },
    strict: true,
  });
  if (!values["out-dir"]) {
    throw new Error("Expected --out-dir <directory>.");
  }
  const outDir = path.resolve(values["out-dir"]);
  await mkdir(outDir, { recursive: true });

  const downloads = await Promise.all(CMS_DATASET_SPECS.map(fetchDatasetMetadata));
  const files: Record<string, { path: string; bytes: number; modified: string | null; datasetId: string }> = {};
  for (const download of downloads) {
    const destPath = path.join(outDir, download.filename);
    const bytes = await streamToFile(download, destPath);
    files[download.key] = { path: destPath, bytes, modified: download.modified, datasetId: download.datasetId };
  }
  const nppes = await fetchNppesMonthlyDownload();
  const nppesPath = path.join(outDir, "nppes.zip");
  files.nppes = { path: nppesPath, bytes: await streamToFile(nppes, nppesPath), modified: null, datasetId: nppes.datasetId };
  return { outDir, files };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  fetchCmsDoctorDatasets(process.argv.slice(2))
    .then(summary => console.log(JSON.stringify(summary)))
    .catch(error => {
      console.error(error instanceof Error ? error.message : "CMS dataset fetch failed.");
      process.exitCode = 1;
    });
}
