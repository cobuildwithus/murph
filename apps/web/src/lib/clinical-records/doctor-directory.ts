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
/** One row per distinct surname, with a trigram index; published with the directory. */
export const DOCTOR_LAST_NAME_TABLE = "clinical_doctor_last_name";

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

/** What ranking reads, all carried by the two search indexes, so it costs no row reads. */
export type DoctorRankRow = Pick<DoctorDirectoryRow, "id" | "normalizedName" | "normalizedLastName" | "normalizedCity" | "state" | "latitude" | "longitude"> & {
  /** DOCTOR_PORTAL_SYSTEM_BITS of the systems the doctor's portal candidates use. */
  portalSystems: number;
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
const RANK_COLUMNS = `id, normalized_name AS "normalizedName", normalized_last_name AS "normalizedLastName",
  normalized_city AS "normalizedCity", state, latitude, longitude, portal_systems AS "portalSystems"`;
const LIMIT = 100;

/**
 * Each name form walks a name index in key order and stops at its LIMIT, filtering place on
 * columns the index carries, so a two-letter prefix matching 90k doctors reads about 100 index
 * entries instead of fetching and sorting every match from disk. Exact names need no part of
 * their own: the ordered prefix walk reaches them first. Every column returned is in the index,
 * so the walks read no rows; the caller ranks these and reads only the rows it keeps.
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
  // A one-letter surname would walk every surname under that letter (up to 280 ms on the live
  // directory, against 14 ms for four letters); "john s%" above still finds the exact first name.
  if (filter.lastName.length >= 2 && filter.lastName !== filter.name) {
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
    `(SELECT ${RANK_COLUMNS} FROM ${DOCTOR_DIRECTORY_TABLE} WHERE ${form.where}${scope} ORDER BY ${form.order} LIMIT ${LIMIT})`));
  return { text: parts.join("\nUNION ALL\n"), values };
}

/** The full rows for the doctors a search keeps: one primary-key read each. */
export function doctorRowsQuery(ids: readonly string[]): { text: string; values: unknown[] } {
  return { text: `SELECT ${COLUMNS} FROM ${DOCTOR_DIRECTORY_TABLE} WHERE id = ANY ($1::text[])`, values: [ids] };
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

/** Full rows for some of a search's ids, read in the same snapshot as its index columns. */
export type DoctorRowReader = (ids: readonly string[]) => Promise<DoctorDirectoryRow[]>;

/**
 * The name windows' index columns go to `choose`, which reads full rows only for the ids it needs:
 * the heap does not fit in memory, and each cold row costs most of a millisecond. All reads share
 * one snapshot. Doctor rows are additive to portal search: an unset or unreachable directory
 * yields no doctors, not a failed search.
 */
export async function readDoctorDirectory<Result>(filter: DoctorDirectoryFilter,
  choose: (ranks: DoctorRankRow[], readRows: DoctorRowReader) => Promise<Result[]>): Promise<Result[]> {
  return readDirectory(async query => choose(await query<DoctorRankRow>(doctorDirectoryQuery(filter)),
    async ids => ids.length ? query<DoctorDirectoryRow>(doctorRowsQuery(ids)) : []));
}

export type DoctorNameCandidate = {
  normalizedName: string;
  normalizedLastName: string;
  displayName: string;
  primarySpecialty: string | null;
  city: string | null;
  state: string | null;
};
/**
 * Surnames kept from each search, and names offered, for one typed name. A one-edit surname can
 * have dozens of neighbours, so that search keeps more: measured on live typos, 20 reached the
 * right name 98-100% of the time against 84-97% for 5, at the same speed.
 */
const NAME_FIX_SURNAMES = 5;
const NAME_FIX_NEAR_SURNAMES = 20;
export const NAME_FIX_CANDIDATES = 12;
const SURNAME_SIMILARITY = 0.35;
const LETTERS = "abcdefghijklmnopqrstuvwxyz";

/** Every spelling one edit from a word: a letter dropped, added or changed, or two neighbours swapped. */
export function oneEditSpellings(word: string): string[] {
  const spellings = new Set<string>();
  for (let i = 0; i <= word.length; i++) {
    const head = word.slice(0, i), tail = word.slice(i);
    if (tail) spellings.add(head + tail.slice(1));
    if (tail.length > 1) spellings.add(head + tail[1] + tail[0] + tail.slice(2));
    for (const letter of LETTERS) {
      spellings.add(head + letter + tail);
      if (tail) spellings.add(head + letter + tail.slice(1));
    }
  }
  return [...spellings].filter(spelling => spelling !== word);
}

/**
 * Directory names close to a typed name that matched nothing: the surnames one edit from the typed
 * surname (exact keys, most doctors first) and the surnames most like it (trigram index, which
 * misses swapped letters in short words), then the names under them most like the whole typed name.
 * Each name comes with one office's specialty and place, so a picker can tell them apart.
 * pg_trgm lives in public (the importer installs it there), so its uses name that schema.
 */
export function doctorNameCandidatesQuery(input: { name: string; lastName: string; state: string }): { text: string; values: unknown[] } {
  const values: unknown[] = [input.lastName, input.name, oneEditSpellings(input.lastName)];
  const state = input.state ? ` AND state = $${values.push(input.state)}` : "";
  return { text: `
    WITH surnames AS (
      (SELECT last_name FROM ${DOCTOR_LAST_NAME_TABLE}
      WHERE last_name = ANY ($3::text[])
      ORDER BY doctors DESC, last_name
      LIMIT ${NAME_FIX_NEAR_SURNAMES})
      UNION
      (SELECT last_name FROM ${DOCTOR_LAST_NAME_TABLE}
      WHERE last_name OPERATOR(public.%) $1 AND public.similarity(last_name, $1) >= ${SURNAME_SIMILARITY}
      ORDER BY public.similarity(last_name, $1) DESC, doctors DESC, last_name
      LIMIT ${NAME_FIX_SURNAMES})
    ), names AS (
      SELECT normalized_name, min(id) AS id FROM ${DOCTOR_DIRECTORY_TABLE}
      WHERE normalized_last_name IN (SELECT last_name FROM surnames)${state}
      GROUP BY normalized_name
      ORDER BY public.similarity(normalized_name, $2) DESC, normalized_name
      LIMIT ${NAME_FIX_CANDIDATES}
    )
    SELECT d.normalized_name AS "normalizedName", d.normalized_last_name AS "normalizedLastName", d.display_name AS "displayName",
      d.primary_specialty AS "primarySpecialty", d.city, d.state
    FROM names JOIN ${DOCTOR_DIRECTORY_TABLE} d ON d.id = names.id
    ORDER BY public.similarity(d.normalized_name, $2) DESC, d.normalized_name`, values };
}

/** Before the first snapshot with the surname table, or with the directory down, there are no candidates. */
export async function readDoctorNameCandidates(input: { name: string; lastName: string; state: string }): Promise<DoctorNameCandidate[]> {
  return readDirectory(query => query<DoctorNameCandidate>(doctorNameCandidatesQuery(input)));
}

type DirectoryQuery = <Row extends pg.QueryResultRow>(statement: { text: string; values: unknown[] }) => Promise<Row[]>;

async function readDirectory<Row>(read: (query: DirectoryQuery) => Promise<Row[]>): Promise<Row[]> {
  const database = doctorDirectoryPool();
  if (!database) return [];
  let client: pg.PoolClient | null = null;
  try {
    client = await database.connect();
    // PlanetScale's pooled endpoint rejects statement_timeout as a startup parameter, and a
    // client-side timeout leaves the backend running; bound the read on the server instead.
    await client.query(`BEGIN READ ONLY; SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
    const connected = client;
    const rows = await read(async statement => (await connected.query(statement.text, statement.values)).rows);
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
