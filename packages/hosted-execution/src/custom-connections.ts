import * as z from "@murphai/contracts/zod-runtime";
import {
  HOSTED_CUSTOM_CONNECTION_CATALOG_PATTERN,
  HOSTED_CUSTOM_CONNECTION_ID_PATTERN,
  HOSTED_CUSTOM_CONNECTION_MANIFEST_MAX_ENTRIES,
  HOSTED_CUSTOM_CONNECTION_SLUG_PATTERN,
} from "./runtime-control-values.ts";

export const HOSTED_CUSTOM_CONNECTIONS_MANIFEST_PATH = "/api/internal/custom-connections/manifest";

// Only nonsecret mount identity crosses the Web/runtime boundary.
export const hostedCustomConnectionManifestEntrySchema = z.object({
  id: z.string().regex(HOSTED_CUSTOM_CONNECTION_ID_PATTERN),
  slug: z.string().regex(HOSTED_CUSTOM_CONNECTION_SLUG_PATTERN),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  catalog: z.string().regex(HOSTED_CUSTOM_CONNECTION_CATALOG_PATTERN),
}).strip();

export const hostedCustomConnectionsManifestSchema = z.object({
  connections: z.array(hostedCustomConnectionManifestEntrySchema).max(HOSTED_CUSTOM_CONNECTION_MANIFEST_MAX_ENTRIES),
}).strip().refine(({ connections }) =>
  new Set(connections.map(entry => entry.id)).size === connections.length
  && new Set(connections.map(entry => entry.slug)).size === connections.length,
);

export type HostedCustomConnectionManifestEntry = z.infer<typeof hostedCustomConnectionManifestEntrySchema>;

export interface HostedCustomConnectionsPort {
  readManifest(): Promise<readonly HostedCustomConnectionManifestEntry[]>;
}
