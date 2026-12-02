import "server-only";

import { attachDatabasePool } from "@vercel/functions";
import pg, { type Pool as PgPool } from "pg";

import { normalizeProductLabelsConnectionString } from "../product-labels-connection";

/**
 * The public CMS doctor directory lives in its own Postgres database so the weekly
 * multi-million-row refresh never competes with the primary database for disk or WAL.
 * The importer owns the table; Web only reads it.
 */
export const DOCTOR_DIRECTORY_DATABASE_ENV = "MURPH_DOCTOR_DIRECTORY_DB_URL";
export const DOCTOR_DIRECTORY_TABLE = "clinical_doctor_directory";

export type DoctorDirectoryRow = {
  id: string;
  npi: string;
  normalizedName: string;
  normalizedLastName: string;
  displayName: string;
  credentials: string | null;
  primarySpecialty: string | null;
  practiceName: string | null;
  street: string[];
  city: string | null;
  normalizedCity: string;
  state: string | null;
  postalCode: string | null;
  latitude: number | null;
  longitude: number | null;
  portalCandidates: unknown;
};

/** All text is `normalizeDoctorText` output ([a-z0-9 ]), so it cannot carry LIKE wildcards. */
export type DoctorDirectoryFilter = {
  name: string;
  lastName: string;
  state: string;
  city: string;
  box: { minLat: number; maxLat: number; minLon: number; maxLon: number } | null;
};

const COLUMNS = `id, npi, normalized_name AS "normalizedName", normalized_last_name AS "normalizedLastName",
  display_name AS "displayName", credentials, primary_specialty AS "primarySpecialty", practice_name AS "practiceName",
  street, city, normalized_city AS "normalizedCity", state, postal_code AS "postalCode", latitude, longitude,
  portal_candidates AS "portalCandidates"`;
const LIMIT = 100;

/**
 * Each name form walks a name index in key order and stops at its LIMIT, filtering place on
 * columns the index carries, so a two-letter prefix matching 90k doctors reads about 100 index
 * entries instead of fetching and sorting every match from disk. Exact names need no part of
 * their own: the ordered prefix walk reaches them first. Rows are fetched once, by id, at the end.
 */
export function doctorDirectoryQuery(filter: DoctorDirectoryFilter): { text: string; values: unknown[] } {
  const values: unknown[] = [`${filter.name}%`];
  const bind = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const forms = [
    { where: "normalized_name LIKE $1", order: "normalized_name USING ~<~, id" },
    { where: "normalized_last_name LIKE $1", order: "normalized_last_name USING ~<~, normalized_name USING ~<~, id" },
  ];
  // "john smith" also finds "john a smith" and "jonathan smith", and "jon smi" works while the
  // surname is still being typed; for one word this is already inside the last-name prefix.
  if (filter.lastName && filter.lastName !== filter.name) {
    forms.push({
      where: `normalized_last_name LIKE ${bind(`${filter.lastName}%`)} AND normalized_name LIKE ALL (${bind(filter.name.split(" ").map(word => `%${word}%`))}::text[])`,
      order: "normalized_last_name USING ~<~, normalized_name USING ~<~, id",
    });
  }
  const place: string[] = [];
  if (filter.state) place.push(`state = ${bind(filter.state)}`);
  if (filter.city) place.push(`normalized_city = ${bind(filter.city)}`);
  if (filter.box) {
    place.push(`latitude BETWEEN ${bind(filter.box.minLat)} AND ${bind(filter.box.maxLat)}`,
      `longitude BETWEEN ${bind(filter.box.minLon)} AND ${bind(filter.box.maxLon)}`);
  }
  // Nearby matches get their own window so a common name still surfaces doctors in the searched place.
  const scopes = place.length ? ["", ` AND ${place.join(" AND ")}`] : [""];
  const parts = scopes.flatMap(scope => forms.map(form =>
    `(SELECT id FROM ${DOCTOR_DIRECTORY_TABLE} WHERE ${form.where}${scope} ORDER BY ${form.order} LIMIT ${LIMIT})`));
  return { text: `SELECT ${COLUMNS} FROM ${DOCTOR_DIRECTORY_TABLE} WHERE id IN (\n${parts.join("\nUNION ALL\n")}\n)`, values };
}

const STATEMENT_TIMEOUT = "4s";
let pool: PgPool | null = null;

function doctorDirectoryPool(): PgPool | null {
  if (pool) return pool;
  const url = process.env[DOCTOR_DIRECTORY_DATABASE_ENV]?.trim();
  if (!url) return null;
  // Same shape as the primary database pool (prisma.ts): the URL is PlanetScale's pooled
  // PgBouncer endpoint (transaction mode), so every function instance shares a few server
  // connections; each instance keeps a small pool attached to Vercel, and a short idle
  // window stops idle connections from holding the invocation open.
  pool = new pg.Pool({
    connectionString: normalizeProductLabelsConnectionString(url),
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 5_000,
    max: 3,
    // Transport guard only; the server-side bound is SET LOCAL in each read.
    query_timeout: 5_000,
  });
  pool.on("error", () => console.warn("Doctor directory database idle connection error."));
  // A checked-out client's error rejects its query; without a listener it would crash the function.
  pool.on("connect", client => client.on("error", () => undefined));
  attachDatabasePool(pool);
  return pool;
}

/** Doctor rows are additive to portal search: an unset or unreachable directory yields no doctors, not a failed search. */
export async function readDoctorDirectory(filter: DoctorDirectoryFilter): Promise<DoctorDirectoryRow[]> {
  const database = doctorDirectoryPool();
  if (!database) return [];
  const { text, values } = doctorDirectoryQuery(filter);
  let client: pg.PoolClient | null = null;
  try {
    client = await database.connect();
    // PlanetScale's pooled endpoint rejects statement_timeout as a startup parameter, and a
    // client-side timeout leaves the backend running; bound the read on the server instead.
    await client.query(`BEGIN READ ONLY; SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
    const { rows } = await client.query<DoctorDirectoryRow>(text, values);
    await client.query("COMMIT");
    client.release();
    return rows;
  } catch (error) {
    client?.release(true);
    const code = (error as { code?: unknown } | null)?.code;
    console.warn("Doctor directory read failed.", {
      errorName: error instanceof Error ? error.name : typeof error,
      code: typeof code === "string" && /^[A-Za-z0-9_]{1,32}$/u.test(code) ? code : null,
    });
    return [];
  }
}
