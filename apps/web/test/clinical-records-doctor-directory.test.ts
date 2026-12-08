import { afterEach, describe, expect, it, vi } from "vitest";

const pg = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn(), options: [] as unknown[] }));
vi.mock("pg", () => ({ default: { Pool: class {
  constructor(options: unknown) { pg.options.push(options); }
  async connect() { return { query: pg.query, release: pg.release }; }
  on() { return this; }
} } }));
vi.mock("@vercel/functions", () => ({ attachDatabasePool: vi.fn() }));

const filter = { name: "marin vale", lastName: "vale", state: "", city: "", box: null };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  pg.query.mockReset();
  pg.release.mockReset();
  pg.options.length = 0;
});

describe("doctor directory store", () => {
  it("reads bounded ordered windows per name form in one statement, adding place-scoped windows only for a place", async () => {
    const { doctorDirectoryQuery } = await import("../src/lib/clinical-records/doctor-directory");
    const windows = (text: string) => text.match(/ORDER BY [^)]+ LIMIT 100\)/gu)?.length;
    const plain = doctorDirectoryQuery(filter);
    expect(windows(plain.text)).toBe(3);
    // The first-and-last form takes a surname prefix, so a surname still being typed works.
    expect(plain.values).toEqual(["marin vale%", "vale%", ["%marin%", "%vale%"]]);

    // A one-letter surname: the name prefix finds the exact first name without walking every surname under the letter.
    const typing = doctorDirectoryQuery({ ...filter, name: "marin v", lastName: "v" });
    expect(windows(typing.text)).toBe(2);
    expect(typing.values).toEqual(["marin v%"]);
    expect(windows(doctorDirectoryQuery({ ...filter, name: "marin va", lastName: "va" }).text)).toBe(3);

    // One word: the first-and-last form is already inside the last-name prefix.
    const single = doctorDirectoryQuery({ ...filter, name: "vale" });
    expect(windows(single.text)).toBe(2);
    expect(single.values).toEqual(["vale%"]);

    const scoped = doctorDirectoryQuery({ ...filter, state: "MA", city: "sampleton", box: { minLat: 40, maxLat: 44, minLon: -75, maxLon: -67 } });
    expect(windows(scoped.text)).toBe(6);
    expect(scoped.text.split("AND state = $4 AND normalized_city = $5 AND latitude BETWEEN $6 AND $7 AND longitude BETWEEN $8 AND $9")).toHaveLength(4);
    expect(scoped.values.slice(3)).toEqual(["MA", "sampleton", 40, 44, -75, -67]);
  });

  it("returns no doctors without a configured database", async () => {
    vi.stubEnv("MURPH_DOCTOR_DIRECTORY_DB_URL", "");
    const { readDoctorDirectory } = await import("../src/lib/clinical-records/doctor-directory");
    expect(await readDoctorDirectory(filter, async (_ranks, read) => read(["cms-synthetic"]))).toEqual([]);
    expect(pg.options).toHaveLength(0);
  });

  it("keeps provider search alive when the directory database fails, without logging the connection string", async () => {
    vi.stubEnv("MURPH_DOCTOR_DIRECTORY_DB_URL", "postgresql://synthetic:pw@directory.example.test:6432/doctors?sslrootcert=system");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    pg.query.mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(Object.assign(new Error("canceling statement postgresql://synthetic:pw@directory.example.test"), { code: "57014" }));
    const { readDoctorDirectory } = await import("../src/lib/clinical-records/doctor-directory");
    expect(await readDoctorDirectory(filter, async (_ranks, read) => read(["cms-synthetic"]))).toEqual([]);
    expect(pg.options[0]).toMatchObject({ connectionString: "postgresql://synthetic:pw@directory.example.test:6432/doctors", max: 3 });
    expect(warn).toHaveBeenCalledExactlyOnceWith("Doctor directory read failed.", { errorName: "Error", code: "57014" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("pw@");
    // A failed read discards its connection so an aborted transaction never returns to the pool.
    expect(pg.release).toHaveBeenCalledExactlyOnceWith(true);

    // Index columns first, then only the rows the picker keeps, in one read-only transaction.
    const ranks = [{ id: "cms-synthetic", portalSystems: 1 }, { id: "cms-other", portalSystems: 0 }];
    pg.query.mockReset().mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: ranks })
      .mockResolvedValueOnce({ rows: [{ id: "cms-synthetic", displayName: "Dr. Marin Vale" }] }).mockResolvedValueOnce({ rows: [] });
    const choose = vi.fn(async (_ranks: unknown[], read: (ids: string[]) => Promise<unknown[]>) => read(["cms-synthetic"]));
    expect(await readDoctorDirectory(filter, choose)).toEqual([{ id: "cms-synthetic", displayName: "Dr. Marin Vale" }]);
    expect(choose.mock.calls[0]![0]).toEqual(ranks);
    expect(pg.query.mock.calls.map(([text]) => String(text).trimStart().split(" ")[0])).toEqual(["BEGIN", "(SELECT", "SELECT", "COMMIT"]);
    expect(pg.query.mock.calls[2]![1]).toEqual([["cms-synthetic"]]);
    expect(pg.query.mock.calls[0]![0]).toContain("SET LOCAL statement_timeout = '4s'");
    expect(pg.release).toHaveBeenLastCalledWith();
    expect(pg.options).toHaveLength(1);

    // Nothing kept: no row reads.
    pg.query.mockReset().mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: ranks }).mockResolvedValueOnce({ rows: [] });
    expect(await readDoctorDirectory(filter, async (_ranks, read) => read([]))).toEqual([]);
    expect(pg.query.mock.calls.map(([text]) => String(text).trimStart().split(" ")[0])).toEqual(["BEGIN", "(SELECT", "COMMIT"]);
  });
});
