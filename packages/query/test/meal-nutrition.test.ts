import assert from "node:assert/strict";

import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { onTestFinished, test, vi } from "vitest";

import {
  createVaultReadModel,
  listCanonicalEntities,
  readMealNutrientTotals,
  readMealNutritionTotals,
  summarizeMealNutrientTotals,
  summarizeMealNutritionTotals,
  type CanonicalEntity,
  type MealNutrientKey,
  type MealNutrientTotal,
} from "../src/index.ts";
import * as vaultSourceModule from "../src/vault-source.ts";

function createMealEntity(
  entityId: string,
  occurredAt: CanonicalEntity["occurredAt"],
  attributes: CanonicalEntity["attributes"],
  overrides: Partial<CanonicalEntity> = {},
): CanonicalEntity {
  return {
    entityId,
    primaryLookupId: entityId,
    lookupIds: [entityId],
    family: "event",
    recordClass: "ledger",
    kind: "meal",
    status: "active",
    occurredAt,
    date: typeof occurredAt === "string" && occurredAt.length > 0
      ? occurredAt.slice(0, 10)
      : null,
    path: `ledger/events/${entityId}.jsonl`,
    title: "Meal",
    body: null,
    attributes,
    frontmatter: null,
    links: [],
    relatedIds: [],
    stream: null,
    experimentSlug: null,
    tags: [],
    ...overrides,
  };
}

function requireNutrient(
  nutrients: readonly MealNutrientTotal[],
  key: MealNutrientKey,
): MealNutrientTotal {
  const nutrient = nutrients.find((candidate) => candidate.key === key);
  assert.ok(nutrient, `Expected nutrient ${key}.`);
  return nutrient;
}

test("summarizeMealNutrientTotals exposes stable units and sparse meal coverage", () => {
  const readModel = createVaultReadModel({
    vaultRoot: "./vault",
    entities: [
      createMealEntity("meal_1", "2026-04-10T12:00:00.000Z", {
        mealId: "meal_1",
        nutrition: {
          totals: {
            waterGrams: 320,
          },
          micros: {
            ironMg: 4,
            sodiumGrams: 0.5,
            vitaminCMg: 30,
          },
        },
      }),
      createMealEntity("meal_2", "2026-04-10T19:00:00.000Z", {
        mealId: "meal_2",
        nutrition: {
          micros: {
            ironMg: 0,
            vitaminCMg: 20,
            zincMg: 0,
          },
        },
      }),
      createMealEntity("meal_3", "2026-04-10T21:00:00.000Z", {
        mealId: "meal_3",
      }),
      createMealEntity("meal_outside_range", "2026-04-11T08:00:00.000Z", {
        mealId: "meal_outside_range",
        nutrition: {
          micros: {
            potassiumGrams: 2,
          },
        },
      }),
    ],
  });

  const result = summarizeMealNutrientTotals(readModel, {
    from: "2026-04-10",
    to: "2026-04-10",
  });

  assert.equal(result.mealCount, 3);
  assert.equal(result.nutrients.length, 29);
  assert.deepEqual(requireNutrient(result.nutrients, "waterGrams"), {
    category: "water",
    contributingMealCount: 1,
    key: "waterGrams",
    label: "Water",
    total: 320,
    unit: "g",
  });
  assert.deepEqual(requireNutrient(result.nutrients, "sodiumGrams"), {
    category: "mineral",
    contributingMealCount: 1,
    key: "sodiumGrams",
    label: "Sodium",
    total: 0.5,
    unit: "g",
  });
  assert.deepEqual(requireNutrient(result.nutrients, "ironMg"), {
    category: "mineral",
    contributingMealCount: 2,
    key: "ironMg",
    label: "Iron",
    total: 4,
    unit: "mg",
  });
  assert.deepEqual(requireNutrient(result.nutrients, "zincMg"), {
    category: "mineral",
    contributingMealCount: 1,
    key: "zincMg",
    label: "Zinc",
    total: 0,
    unit: "mg",
  });
  assert.deepEqual(requireNutrient(result.nutrients, "potassiumGrams"), {
    category: "mineral",
    contributingMealCount: 0,
    key: "potassiumGrams",
    label: "Potassium",
    total: null,
    unit: "g",
  });
  assert.equal(result.days.length, 1);
  assert.equal(result.days[0]?.date, "2026-04-10");
  assert.equal(result.days[0]?.mealCount, 3);
  assert.deepEqual(
    requireNutrient(result.days[0]?.nutrients ?? [], "vitaminCMg"),
    {
      category: "vitamin",
      contributingMealCount: 2,
      key: "vitaminCMg",
      label: "Vitamin C",
      total: 50,
      unit: "mg",
    },
  );
});

test("summarizeMealNutrientTotals keeps only the latest imported meal revision", () => {
  const readModel = createVaultReadModel({
    vaultRoot: "./vault",
    entities: [
      createMealEntity("evt_old_imported_meal", "2026-04-14T08:00:00.000Z", {
        externalRef: {
          system: "junction",
          resourceType: "junction-cronometer-meal",
          resourceId: "meal-1",
          facet: "meal",
        },
        mealId: "meal_imported_1",
        nutrition: { micros: { magnesiumMg: 40 } },
        recordedAt: "2026-04-14T08:01:00.000Z",
        source: "device",
      }),
      createMealEntity("evt_new_imported_meal", "2026-04-14T08:00:00.000Z", {
        externalRef: {
          system: "junction",
          resourceType: "junction-cronometer-meal",
          resourceId: "meal-1",
          facet: "meal",
        },
        mealId: "meal_imported_1",
        nutrition: { micros: { magnesiumMg: 55 } },
        recordedAt: "2026-04-14T08:05:00.000Z",
        source: "device",
      }),
    ],
  });

  const result = summarizeMealNutrientTotals(readModel);

  assert.equal(result.mealCount, 1);
  assert.deepEqual(requireNutrient(result.nutrients, "magnesiumMg"), {
    category: "mineral",
    contributingMealCount: 1,
    key: "magnesiumMg",
    label: "Magnesium",
    total: 55,
    unit: "mg",
  });
});

test("meal nutrition date bounds apply after imported revision collapse", () => {
  const externalRef = {
    system: "junction",
    resourceType: "junction-cronometer-meal",
    resourceId: "meal-date-correction",
    facet: "meal",
  };
  const readModel = createVaultReadModel({
    vaultRoot: "./vault",
    entities: [
      createMealEntity("evt_old_date", "2026-04-14T23:30:00.000Z", {
        externalRef,
        mealId: "meal_imported_date_correction",
        nutrition: {
          micros: { magnesiumMg: 40 },
          totals: { calories: 200 },
        },
        recordedAt: "2026-04-14T23:35:00.000Z",
        source: "device",
      }),
      createMealEntity("evt_corrected_date", "2026-04-15T00:30:00.000Z", {
        externalRef,
        mealId: "meal_imported_date_correction",
        nutrition: {
          micros: { magnesiumMg: 55 },
          totals: { calories: 250 },
        },
        recordedAt: "2026-04-15T01:00:00.000Z",
        source: "device",
      }),
    ],
  });

  const oldDayNutrients = summarizeMealNutrientTotals(readModel, {
    from: "2026-04-14",
    to: "2026-04-14",
  });
  const newDayNutrients = summarizeMealNutrientTotals(readModel, {
    from: "2026-04-15",
    to: "2026-04-15",
  });
  const combinedNutrients = summarizeMealNutrientTotals(readModel, {
    from: "2026-04-14",
    to: "2026-04-15",
  });
  const oldDayMacros = summarizeMealNutritionTotals(readModel, {
    from: "2026-04-14",
    to: "2026-04-14",
  });
  const newDayMacros = summarizeMealNutritionTotals(readModel, {
    from: "2026-04-15",
    to: "2026-04-15",
  });
  const combinedMacros = summarizeMealNutritionTotals(readModel, {
    from: "2026-04-14",
    to: "2026-04-15",
  });

  assert.equal(oldDayNutrients.mealCount, 0);
  assert.equal(
    requireNutrient(oldDayNutrients.nutrients, "magnesiumMg").total,
    null,
  );
  assert.equal(newDayNutrients.mealCount, 1);
  assert.equal(
    requireNutrient(newDayNutrients.nutrients, "magnesiumMg").total,
    55,
  );
  assert.equal(combinedNutrients.mealCount, 1);
  assert.equal(
    requireNutrient(combinedNutrients.nutrients, "magnesiumMg").total,
    55,
  );

  assert.deepEqual(
    [oldDayMacros.mealCount, newDayMacros.mealCount, combinedMacros.mealCount],
    [0, 1, 1],
  );
  assert.equal(oldDayMacros.totals.calories.total, null);
  assert.equal(newDayMacros.totals.calories.total, 250);
  assert.equal(combinedMacros.totals.calories.total, 250);
});

test("summarizeMealNutritionTotals aggregates range and day totals from meal nutrition", () => {
  const readModel = createVaultReadModel({
    vaultRoot: "./vault",
    entities: [
      createMealEntity("meal_1", "2026-04-10T12:00:00.000Z", {
        mealId: "meal_1",
        nutrition: {
          totals: {
            calories: 620,
            proteinGrams: 42,
            carbsGrams: 55,
            fatGrams: 21,
          },
        },
      }),
      createMealEntity("meal_2", "2026-04-10T19:00:00.000Z", {
        mealId: "meal_2",
        nutrition: {
          totals: {
            calories: 480,
            proteinGrams: 28,
            carbsGrams: 38,
            fiberGrams: 9,
          },
        },
      }),
      createMealEntity("meal_3", "2026-04-11T08:15:00.000Z", {
        mealId: "meal_3",
        nutrition: {
          totals: {
            calories: 390,
            proteinGrams: 24,
            fatGrams: 13,
            fiberGrams: 6,
          },
        },
      }),
      createMealEntity("meal_4", "2026-04-12T08:15:00.000Z", {
        mealId: "meal_4",
        nutrition: {
          totals: {
            calories: 999,
            proteinGrams: 99,
          },
        },
      }),
    ],
  });

  const result = summarizeMealNutritionTotals(readModel, {
    from: "2026-04-10",
    to: "2026-04-11",
  });

  assert.equal(result.mealCount, 3);
  assert.deepEqual(result.totals, {
    calories: { total: 1490, mealCount: 3 },
    proteinGrams: { total: 94, mealCount: 3 },
    carbsGrams: { total: 93, mealCount: 2 },
    fatGrams: { total: 34, mealCount: 2 },
    fiberGrams: { total: 15, mealCount: 2 },
  });
  assert.deepEqual(result.days, [
    {
      date: "2026-04-10",
      mealCount: 2,
      totals: {
        calories: { total: 1100, mealCount: 2 },
        proteinGrams: { total: 70, mealCount: 2 },
        carbsGrams: { total: 93, mealCount: 2 },
        fatGrams: { total: 21, mealCount: 1 },
        fiberGrams: { total: 9, mealCount: 1 },
      },
    },
    {
      date: "2026-04-11",
      mealCount: 1,
      totals: {
        calories: { total: 390, mealCount: 1 },
        proteinGrams: { total: 24, mealCount: 1 },
        carbsGrams: { total: null, mealCount: 0 },
        fatGrams: { total: 13, mealCount: 1 },
        fiberGrams: { total: 6, mealCount: 1 },
      },
    },
  ]);
});

test("summarizeMealNutritionTotals ignores malformed nutrition and handles fallback dates", () => {
  const readModel = createVaultReadModel({
    vaultRoot: "./vault",
    entities: [
      createMealEntity("meal_bad_attrs", "2026-04-12T08:00:00.000Z", {}),
      createMealEntity("meal_missing_totals", "2026-04-12T09:00:00.000Z", {
        mealId: "meal_missing_totals",
        nutrition: {
          provenance: {
            source: "estimated",
          },
        },
      }),
      createMealEntity("meal_bad_number", "2026-04-12T10:00:00.000Z", {
        mealId: "meal_bad_number",
        nutrition: {
          totals: {
            calories: Number.NaN,
            proteinGrams: 30,
          },
        },
      }),
      createMealEntity(
        "meal_fallback_date",
        "2026-04-13T07:30:00.000Z",
        {
          mealId: "meal_fallback_date",
          nutrition: {
            totals: {
              calories: 410,
              proteinGrams: 24,
            },
          },
        },
        {
          date: null,
        },
      ),
      createMealEntity(
        "meal_without_day_bucket",
        null,
        {
          mealId: "meal_without_day_bucket",
          nutrition: {
            totals: {
              calories: 250,
              fiberGrams: 7,
            },
          },
        },
        {
          date: null,
        },
      ),
    ],
  });

  const result = summarizeMealNutritionTotals(readModel);

  assert.equal(result.from, null);
  assert.equal(result.to, null);
  assert.equal(result.mealCount, 5);
  assert.deepEqual(result.totals, {
    calories: { total: 660, mealCount: 2 },
    proteinGrams: { total: 54, mealCount: 2 },
    carbsGrams: { total: null, mealCount: 0 },
    fatGrams: { total: null, mealCount: 0 },
    fiberGrams: { total: 7, mealCount: 1 },
  });
  assert.deepEqual(result.days, [
    {
      date: "2026-04-12",
      mealCount: 3,
      totals: {
        calories: { total: null, mealCount: 0 },
        proteinGrams: { total: 30, mealCount: 1 },
        carbsGrams: { total: null, mealCount: 0 },
        fatGrams: { total: null, mealCount: 0 },
        fiberGrams: { total: null, mealCount: 0 },
      },
    },
    {
      date: "2026-04-13",
      mealCount: 1,
      totals: {
        calories: { total: 410, mealCount: 1 },
        proteinGrams: { total: 24, mealCount: 1 },
        carbsGrams: { total: null, mealCount: 0 },
        fatGrams: { total: null, mealCount: 0 },
        fiberGrams: { total: null, mealCount: 0 },
      },
    },
  ]);
});

test("summarizeMealNutritionTotals keeps the latest imported meal revision", () => {
  const readModel = createVaultReadModel({
    vaultRoot: "./vault",
    entities: [
      createMealEntity("evt_old_imported_meal", "2026-04-14T08:00:00.000Z", {
        externalRef: {
          system: "junction",
          resourceType: "junction-cronometer-meal",
          resourceId: "meal-1",
          facet: "meal",
        },
        mealId: "meal_imported_1",
        nutrition: {
          totals: {
            calories: 400,
            proteinGrams: 10,
          },
        },
        recordedAt: "2026-04-14T08:01:00.000Z",
        source: "device",
      }),
      createMealEntity("evt_new_imported_meal", "2026-04-14T08:00:00.000Z", {
        externalRef: {
          system: "junction",
          resourceType: "junction-cronometer-meal",
          resourceId: "meal-1",
          facet: "meal",
        },
        mealId: "meal_imported_1",
        nutrition: {
          totals: {
            calories: 425,
            proteinGrams: 12,
          },
        },
        recordedAt: "2026-04-14T08:05:00.000Z",
        source: "device",
      }),
      createMealEntity("evt_old_imported_no_ref", "2026-04-14T12:00:00.000Z", {
        mealId: "meal_imported_without_ref",
        nutrition: {
          totals: {
            calories: 500,
            carbsGrams: 20,
          },
        },
        recordedAt: "2026-04-14T12:01:00.000Z",
        source: "device",
      }),
      createMealEntity("evt_new_imported_no_ref", "2026-04-14T12:00:00.000Z", {
        mealId: "meal_imported_without_ref",
        nutrition: {
          totals: {
            calories: 540,
            carbsGrams: 24,
          },
        },
        recordedAt: "2026-04-14T12:03:00.000Z",
        source: "device",
      }),
      // Manual meals stay append-only even when they share the imported
      // meal's externalRef and mealId.
      createMealEntity("evt_manual_same_meal", "2026-04-14T19:00:00.000Z", {
        externalRef: {
          system: "junction",
          resourceType: "junction-cronometer-meal",
          resourceId: "meal-1",
          facet: "meal",
        },
        mealId: "meal_imported_1",
        nutrition: {
          totals: {
            calories: 100,
          },
        },
        recordedAt: "2026-04-14T19:01:00.000Z",
        source: "manual",
      }),
    ],
  });

  const result = summarizeMealNutritionTotals(readModel);

  assert.equal(result.mealCount, 3);
  assert.deepEqual(result.totals, {
    calories: { total: 1065, mealCount: 3 },
    proteinGrams: { total: 12, mealCount: 1 },
    carbsGrams: { total: 24, mealCount: 1 },
    fatGrams: { total: null, mealCount: 0 },
    fiberGrams: { total: null, mealCount: 0 },
  });
  assert.deepEqual(result.days, [
    {
      date: "2026-04-14",
      mealCount: 3,
      totals: {
        calories: { total: 1065, mealCount: 3 },
        proteinGrams: { total: 12, mealCount: 1 },
        carbsGrams: { total: 24, mealCount: 1 },
        fatGrams: { total: null, mealCount: 0 },
        fiberGrams: { total: null, mealCount: 0 },
      },
    },
  ]);
});

test("meal totals agree across unbuilt, fresh and stale projections after cross-month corrections", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "meal-query-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "ledger/events/2026");
  await mkdir(dir, { recursive: true });
  const date = "2026-02-28";
  const options = { from: date, to: date, resolveGoals: true };
  const base = {
    id: "evt_breakfast", mealId: "meal_breakfast", kind: "meal", source: "manual",
    dayKey: date, occurredAt: "2026-03-01T04:30:00Z", timeZone: "America/New_York",
    nutrition: { totals: { calories: 345 }, micros: { ironMg: 3 } },
  };
  const original = {
    ...base, id: "evt_original", mealId: "meal_original", source: "device",
    occurredAt: "2026-02-28T16:45:00Z", recordedAt: "2026-02-28T16:46:00Z",
    externalRef: { system: "fixture", resourceType: "meal", resourceId: "imported" },
  };
  const revised = {
    ...original, id: "evt_revised", mealId: "meal_revised", dayKey: "2026-03-01",
    occurredAt: "2026-03-01T17:00:00Z", recordedAt: "2026-03-02T13:00:00Z",
  };
  await writeFile(path.join(dir, "2026-02.jsonl.gz"), gzipSync(JSON.stringify(original) + "\n"));
  const march = path.join(dir, "2026-03.jsonl");
  await writeFile(march, [base, revised].map(row => JSON.stringify(row)).join("\n") + "\n");
  const totals = () => Promise.all([readMealNutritionTotals(root, options), readMealNutrientTotals(root, options)]);
  const unbuilt = await totals();
  assert.equal(unbuilt[0].mealCount, 1);
  assert.equal(unbuilt[0].totals.calories.total, 345);
  assert.equal(unbuilt[0].goalContext?.status, "missing");
  assert.equal(requireNutrient(unbuilt[1].nutrients, "ironMg").total, 3);
  await listCanonicalEntities(root, { family: "event" });
  const read = vi.spyOn(vaultSourceModule, "readCanonicalEntityFamilySource");
  try {
    assert.deepEqual(await totals(), unbuilt);
    assert.deepEqual(read.mock.calls.map(call => call[1]), ["goal"]);
    await appendFile(march, JSON.stringify({ ...base, lifecycle: { revision: 2, state: "deleted" } }) + "\n");
    await mkdir(path.join(root, "ledger/assessments/2026"), { recursive: true });
    await writeFile(path.join(root, "ledger/assessments/2026/2026-03.jsonl"), "invalid fixture\n");
    const stale = await totals();
    assert.equal(stale[0].mealCount, 0);
    assert.equal(stale[1].mealCount, 0);
  } finally { read.mockRestore(); }
});
