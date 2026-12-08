import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { getPrisma } from "../src/lib/prisma";

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !/^postgres(?:ql)?:\/\/[^/]*@(?:localhost|127\.0\.0\.1):\d+\/murph_test(?:_[a-z0-9_]+)?$/u.test(process.env.DATABASE_URL ?? ""))
  throw new Error("Expected an isolated local test database.");

it.skipIf(!enabled)("keeps one insert winner per catalogue and opaque lookup", async () => {
  const cache = getPrisma().healthTimeTaskDecision;
  const lookup = randomUUID();
  const row = { lookup, catalogVersion: "test-a", class: "walking", dose: 12, unit: "session minutes" };
  try {
    const writes = await Promise.all([12, 17].map(dose => cache.createMany({ data: { ...row, dose }, skipDuplicates: true })));
    expect(writes.map(w => w.count).sort()).toEqual([0, 1]);
    await cache.createMany({ data: { ...row, catalogVersion: "test-b", dose: null } });
    const rows = await cache.findMany({ where: { lookup }, orderBy: { catalogVersion: "asc" } });
    expect(rows).toHaveLength(2);
    expect(rows[0].dose).toBe(writes[0].count ? 12 : 17);
    expect(rows[1].dose).toBeNull();
    await expect(cache.createMany({ data: { ...row, catalogVersion: "test-c", dose: -2 } })).rejects.toThrow();
  } finally {
    await cache.deleteMany({ where: { lookup } });
  }
});
