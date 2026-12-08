import { gunzipSync } from "node:zlib";

export type AthenaSite = [city: string, state: string, postalCode: string, street: string[]];
export type AthenaOrganization = [name: string, sites: AthenaSite[]];
export type AthenaDirectoryRow = [base: string, organizations: AthenaOrganization[]];

type Artifact = typeof import("./athena-directory.v1.json");

export function readAthenaDirectoryArtifact(): Artifact {
  // Keep the published directory out of the default-off path. The literal request is statically traceable by the Web bundler.
  // oxlint-disable-next-line typescript/no-require-imports -- synchronous directory lookups require a lazy, statically traceable asset.
  return require("./athena-directory.v1.json") as Artifact;
}

export function decodeAthenaDirectoryArtifact(artifact: Artifact): AthenaDirectoryRow[] {
  if (artifact.schema !== "murph.athena-directory.v1") throw new Error("Unsupported athenahealth directory.");
  const bytes = gunzipSync(Buffer.from(artifact.rowsGzip, "base64"), { maxOutputLength: 64 * 1024 * 1024 });
  const decoded: AthenaDirectoryRow[] = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(decoded) || decoded.length !== artifact.entryCount) throw new Error("Invalid bundled athenahealth directory.");
  return decoded;
}
