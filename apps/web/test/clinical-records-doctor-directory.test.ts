import { afterEach, describe, expect, it, vi } from "vitest";

const pg = vi.hoisted(() => ({ query: vi.fn(), options: [] as unknown[] }));
vi.mock("pg", () => ({ default: { Pool: class {
  constructor(options: unknown) { pg.options.push(options); }
  query = pg.query;
  on() { return this; }
} } }));
vi.mock("@vercel/functions", () => ({ attachDatabasePool: vi.fn() }));

const filter = { name: "marin vale", lastName: "vale", state: "", city: "", box: null };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  pg.query.mockReset();
  pg.options.length = 0;
});

describe("doctor directory store", () => {
  it("reads exact names and the name match in one statement, adding the place-scoped match only for a place", async () => {
    const { doctorDirectoryQuery } = await import("../src/lib/clinical-records/doctor-directory");
    const plain = doctorDirectoryQuery(filter);
    expect(plain.text.match(/UNION ALL/gu)).toHaveLength(1);
    expect(plain.text).toContain("LIMIT 40");
    expect(plain.values).toEqual(["marin vale", "marin vale%", "vale", ["%marin%", "%vale%"]]);

    const scoped = doctorDirectoryQuery({ ...filter, state: "MA", city: "sampleton", box: { minLat: 40, maxLat: 44, minLon: -75, maxLon: -67 } });
    expect(scoped.text.match(/UNION ALL/gu)).toHaveLength(2);
    expect(scoped.text).toContain("state = $5 AND normalized_city = $6 AND latitude BETWEEN $7 AND $8 AND longitude BETWEEN $9 AND $10");
    expect(scoped.values.slice(4)).toEqual(["MA", "sampleton", 40, 44, -75, -67]);
  });

  it("returns no doctors without a configured database", async () => {
    vi.stubEnv("MURPH_DOCTOR_DIRECTORY_DB_URL", "");
    const { readDoctorDirectory } = await import("../src/lib/clinical-records/doctor-directory");
    expect(await readDoctorDirectory(filter)).toEqual([]);
    expect(pg.options).toHaveLength(0);
  });

  it("keeps provider search alive when the directory database fails, without logging the connection string", async () => {
    vi.stubEnv("MURPH_DOCTOR_DIRECTORY_DB_URL", "postgresql://synthetic:pw@directory.example.test:6432/doctors?sslrootcert=system");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    pg.query.mockRejectedValue(Object.assign(new Error("connect failed postgresql://synthetic:pw@directory.example.test"), { code: "ECONNREFUSED" }));
    const { readDoctorDirectory } = await import("../src/lib/clinical-records/doctor-directory");
    expect(await readDoctorDirectory(filter)).toEqual([]);
    expect(pg.options[0]).toMatchObject({ connectionString: "postgresql://synthetic:pw@directory.example.test:6432/doctors", max: 3 });
    expect(warn).toHaveBeenCalledExactlyOnceWith("Doctor directory read failed.", { errorName: "Error", code: "ECONNREFUSED" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("pw@");

    pg.query.mockResolvedValue({ rows: [{ id: "cms-synthetic" }] });
    expect(await readDoctorDirectory(filter)).toEqual([{ id: "cms-synthetic" }]);
    expect(pg.options).toHaveLength(1);
  });
});
