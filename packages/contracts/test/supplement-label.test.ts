import { describe, expect, it } from "vitest";

import { projectCompactSupplementLabel } from "../src/supplement-label.ts";

const dsldLabel = {
  servingSizes: [{ minQuantity: 2, maxQuantity: 3, unit: "Capsule(s)", servingsPerContainer: 60 }],
  ingredientRows: [
    {
      name: "Magnesium",
      quantity: [{ quantity: 200, unit: "mg" }],
      forms: [{ name: "Magnesium Glycinate" }, { name: "Magnesium Glycinate" }, "Magnesium Oxide"],
      notes: "from two forms",
      nestedRows: [
        {
          name: "Herbal Blend",
          quantity: [{ quantity: 50, unit: "mg" }],
          nestedRows: [
            { name: "Leaf", nestedRows: [{ name: "Too deep" }] },
          ],
        },
      ],
    },
    { name: "  " },
    42,
  ],
  otheringredients: { ingredients: [{ name: "Gelatin" }, "gelatin", { name: "Rice  Flour" }] },
  rawDsldPayload: { kept: false },
};

const manufacturerLabel = {
  servingSize: " 1 scoop (5 g) ",
  servingsPerContainer: "about 30",
  calories: 20,
  activeIngredients: ["Creatine Monohydrate", { name: "Vitamin C", amount: 90, unit: "mg", form: "Ascorbic Acid", note: "Ascorbic Acid" }],
  nutritionRows: [{ name: "Calories", value: 20 }, { name: "" }, "not a row"],
  otherIngredients: "Natural flavor,\n  citric acid",
};

describe("projectCompactSupplementLabel", () => {
  it("projects a DSLD label to the compact fields", () => {
    expect(projectCompactSupplementLabel(dsldLabel)).toEqual({
      servingSize: "2-3 Capsule(s)",
      servingsPerContainer: "60",
      activeIngredients: [
        {
          name: "Magnesium",
          amount: 200,
          unit: "mg",
          form: "Magnesium Glycinate, Magnesium Oxide",
          note: "from two forms",
          nested: [
            {
              name: "Herbal Blend",
              amount: 50,
              unit: "mg",
              nested: [{ name: "Leaf" }],
            },
          ],
        },
      ],
      otherIngredients: "Gelatin, Rice Flour",
    });
  });

  it("projects a manufacturer label and drops a note that repeats the form", () => {
    expect(projectCompactSupplementLabel(manufacturerLabel)).toEqual({
      servingSize: "1 scoop (5 g)",
      servingsPerContainer: "about 30",
      calories: 20,
      activeIngredients: [
        { name: "Creatine Monohydrate" },
        { name: "Vitamin C", amount: 90, unit: "mg", form: "Ascorbic Acid" },
      ],
      nutritionRows: [{ name: "Calories", amount: 20 }],
      otherIngredients: "Natural flavor, citric acid",
    });
  });

  it.each([null, undefined, "label", 7, [], [{ name: "Zinc" }]])("returns an empty label for %j", (value) => {
    expect(projectCompactSupplementLabel(value)).toEqual({});
  });

  it("bounds ingredient rows, nutrition rows and other-ingredients text", () => {
    const projected = projectCompactSupplementLabel({
      activeIngredients: Array.from({ length: 120 }, (_, index) => ({ name: `Ingredient ${index}` })),
      nutritionRows: Array.from({ length: 40 }, (_, index) => ({ name: `Row ${index}` })),
      otherIngredients: "x".repeat(600),
    });
    expect(projected.activeIngredients).toHaveLength(100);
    expect(projected.nutritionRows).toHaveLength(32);
    expect(projected.otherIngredients).toHaveLength(500);
    expect(projected.otherIngredients?.endsWith("...")).toBe(true);
  });

  it("returns an already compact label unchanged", () => {
    for (const label of [dsldLabel, manufacturerLabel, { otherIngredients: "y".repeat(700) }]) {
      const once = projectCompactSupplementLabel(label);
      expect(projectCompactSupplementLabel(once)).toEqual(once);
    }
  });
});
