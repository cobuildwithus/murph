import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getFoodById: vi.fn(),
  getFoodByIds: vi.fn(),
  getFoodByUpc: vi.fn(),
  searchFoods: vi.fn(),
  toFoodNutritionSearchItem: vi.fn((item: Record<string, unknown>) => {
    const identity = Object.fromEntries(
      Object.entries(item).filter(([key]) =>
        key !== "contaminants" && key !== "label"),
    );

    return {
      ...identity,
      contaminantSummary: {
        status: "no_known_product_tests",
        murphConcernLevel: "unknown",
        alertCount: 0,
        alertsTruncated: false,
        alerts: [],
        observationCount: 0,
        observationsTruncated: false,
        observations: [],
      },
      label: {
        nutrition: {
          basis: "per_100_g",
          rows: [],
        },
        serving: null,
      },
    };
  }),
}));

vi.mock("@/src/lib/foods", () => ({
  getFoodById: mocks.getFoodById,
    getFoodByIds: mocks.getFoodByIds,
  getFoodByUpc: mocks.getFoodByUpc,
  searchFoods: mocks.searchFoods,
  toFoodNutritionSearchItem: mocks.toFoodNutritionSearchItem,
}));

type FoodsRouteModule = typeof import("../app/api/foods/route");

let foodsRoute: FoodsRouteModule;

async function waitForStartedSearches(
  releases: Array<() => void>,
  expectedCount: number,
): Promise<void> {
  const startedAt = Date.now();

  while (releases.length < expectedCount) {
    if (Date.now() - startedAt > 1_000) {
      throw new Error(`timed out waiting for ${expectedCount} active searches`);
    }

    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  expect(releases).toHaveLength(expectedCount);
}

describe("foods API route", () => {
  beforeAll(async () => {
    foodsRoute = await import("../app/api/foods/route");
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.MURPH_DATA_API_KEY = "test-data-api-key";
  });

  it("fails closed when the bearer token is missing", async () => {
    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?q=yogurt"),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
    expect(mocks.searchFoods).not.toHaveBeenCalled();
  });

  it("fails closed when the route key is not configured", async () => {
    delete process.env.MURPH_DATA_API_KEY;

    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?q=yogurt", {
        headers: {
          authorization: "Bearer test-data-api-key",
        },
      }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "foods_api_unconfigured",
    });
  });

  it("searches labels with bounded limits", async () => {
    mocks.searchFoods.mockResolvedValue([
      {
        id: "fdc:123",
        dataOrigin: "usda_branded",
        dataOriginId: "123",
        name: "Greek Yogurt",
        brand: "Example Dairy",
        upc: "123456789012",
        offMarket: false,
        label: {
          servingSize: 170,
          servingSizeUnit: "g",
          nutrients: [
            {
              name: "Protein",
              value: 10,
              unit: "g",
            },
          ],
        },
      },
    ]);

    const response = await foodsRoute.GET(
      new Request(
        "https://web.example.test/api/foods?q=yogurt&limit=99&includeOffMarket=true",
        {
          headers: {
            authorization: "Bearer test-data-api-key",
          },
        },
      ),
    );

    expect(response.status).toBe(200);
    expect(mocks.searchFoods).toHaveBeenCalledWith({
      q: "yogurt",
      limit: 50,
      includeOffMarket: true,
    });
    await expect(response.json()).resolves.toEqual({
      items: [
        {
          id: "fdc:123",
          dataOrigin: "usda_branded",
          dataOriginId: "123",
          name: "Greek Yogurt",
          brand: "Example Dairy",
          upc: "123456789012",
          offMarket: false,
          label: {
            servingSize: 170,
            servingSizeUnit: "g",
            nutrients: [
              {
                name: "Protein",
                value: 10,
                unit: "g",
              },
            ],
          },
        },
      ],
    });
  });

  it("uses one search result by default", async () => {
    mocks.searchFoods.mockResolvedValue([]);

    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?q=yogurt", {
        headers: {
          authorization: "Bearer test-data-api-key",
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.searchFoods).toHaveBeenCalledWith({
      q: "yogurt",
      limit: 1,
      includeOffMarket: false,
    });
    await expect(response.json()).resolves.toEqual({ items: [] });
  });

  it("passes generic-only food search requests to the query layer", async () => {
    mocks.searchFoods.mockResolvedValue([
      {
        id: "fdc:331960",
        dataOrigin: "usda_foundation",
        dataOriginId: "331960",
        name: "Chicken, breast, skinless, boneless, meat only, cooked, braised",
        brand: null,
        upc: null,
        offMarket: false,
        label: {
          servingSize: 100,
          servingSizeUnit: "g",
        },
      },
    ]);

    const response = await foodsRoute.GET(
      new Request(
        "https://web.example.test/api/foods?q=chicken%20breast%20cooked%20skinless&genericOnly=true",
        {
          headers: {
            authorization: "Bearer test-data-api-key",
          },
        },
      ),
    );

    expect(response.status).toBe(200);
    expect(mocks.searchFoods).toHaveBeenCalledWith({
      q: "chicken breast cooked skinless",
      genericOnly: true,
      limit: 1,
      includeOffMarket: false,
    });
    await expect(response.json()).resolves.toEqual({
      items: [
        {
          id: "fdc:331960",
          dataOrigin: "usda_foundation",
          dataOriginId: "331960",
          name: "Chicken, breast, skinless, boneless, meat only, cooked, braised",
          brand: null,
          upc: null,
          offMarket: false,
          label: {
            servingSize: 100,
            servingSizeUnit: "g",
          },
        },
      ],
    });
  });

  it("returns compact nutrition facts with exact-label contaminant evidence", async () => {
    const item = {
      id: "fdc:123",
      dataOrigin: "usda_foundation",
      dataOriginId: "123",
      name: "Example food",
      brand: null,
      upc: null,
      offMarket: false,
      label: {
        nutrientsPer100g: [
          { name: "Protein", unit: "g", value: 10 },
        ],
      },
    };
    mocks.searchFoods.mockResolvedValue([item]);

    const response = await foodsRoute.GET(
      new Request(
        "https://web.example.test/api/foods?q=example&nutritionOnly=true",
        {
          headers: {
            authorization: "Bearer test-data-api-key",
          },
        },
      ),
    );

    expect(response.status).toBe(200);
    expect(mocks.searchFoods).toHaveBeenCalledWith({
      q: "example",
      limit: 1,
      includeOffMarket: false,
    });
    expect(mocks.toFoodNutritionSearchItem).toHaveBeenCalledWith(item);
    await expect(response.json()).resolves.toEqual({
      items: [
        expect.objectContaining({
          id: "fdc:123",
          contaminantSummary: {
            status: "no_known_product_tests",
            murphConcernLevel: "unknown",
            alertCount: 0,
            alertsTruncated: false,
            alerts: [],
            observationCount: 0,
            observationsTruncated: false,
            observations: [],
          },
          label: {
            nutrition: {
              basis: "per_100_g",
              rows: [],
            },
            serving: null,
          },
        }),
      ],
    });
  });

  it.each([
    {
      lookup: "id" as const,
      requestQuery: "id=fdc:123",
      value: "fdc:123",
    },
    {
      lookup: "upc" as const,
      requestQuery: "upc=123456789012",
      value: "123456789012",
    },
  ])("projects compact nutrition for exact $lookup GET lookups", async ({
    lookup,
    requestQuery,
    value,
  }) => {
    const item = {
      id: "fdc:123",
      dataOrigin: "usda_branded",
      dataOriginId: "123",
      name: "Exact food",
      brand: "Example Brand",
      upc: "123456789012",
      offMarket: false,
      label: { nutrients: [{ name: "Protein", unit: "g", value: 10 }] },
    };
    if (lookup === "id") {
      mocks.getFoodById.mockResolvedValue(item);
    } else {
      mocks.getFoodByUpc.mockResolvedValue(item);
    }

    const response = await foodsRoute.GET(
      new Request(
        `https://web.example.test/api/foods?${requestQuery}&nutritionOnly=true`,
        {
          headers: {
            authorization: "Bearer test-data-api-key",
          },
        },
      ),
    );

    expect(response.status).toBe(200);
    if (lookup === "id") {
      expect(mocks.getFoodById).toHaveBeenCalledWith({
        id: value,
        includeOffMarket: false,
      });
      expect(mocks.getFoodByUpc).not.toHaveBeenCalled();
    } else {
      expect(mocks.getFoodByUpc).toHaveBeenCalledWith({
        upc: value,
        includeOffMarket: false,
      });
      expect(mocks.getFoodById).not.toHaveBeenCalled();
    }
    expect(mocks.searchFoods).not.toHaveBeenCalled();
    expect(mocks.toFoodNutritionSearchItem).toHaveBeenCalledWith(item);
    await expect(response.json()).resolves.toEqual({
      item: {
        ...item,
        contaminantSummary: expect.objectContaining({
          status: "no_known_product_tests",
          murphConcernLevel: "unknown",
          observationCount: 0,
        }),
        label: {
          nutrition: {
            basis: "per_100_g",
            rows: [],
          },
          serving: null,
        },
      },
    });
  });

  it("returns an empty search without touching the database when q is blank", async () => {
    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?q=%20", {
        headers: {
          authorization: "Bearer test-data-api-key",
        },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ items: [] });
    expect(mocks.searchFoods).not.toHaveBeenCalled();
  });

  it("rejects oversized GET search strings before querying", async () => {
    const response = await foodsRoute.GET(
      new Request(`https://web.example.test/api/foods?q=${"a".repeat(257)}`, {
        headers: {
          authorization: "Bearer test-data-api-key",
        },
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_query" });
    expect(mocks.searchFoods).not.toHaveBeenCalled();
  });

  it("fetches a label by FDC id before search parameters", async () => {
    mocks.getFoodById.mockResolvedValue({
      id: "fdc:123",
      dataOrigin: "usda_foundation",
      dataOriginId: "123",
      name: "Banana",
      brand: null,
      upc: null,
      offMarket: false,
      label: { id: 123 },
    });

    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?id=fdc:123&q=ignored&includeOffMarket=true", {
        headers: {
          authorization: "Bearer test-data-api-key",
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getFoodById).toHaveBeenCalledWith({
      id: "fdc:123",
      includeOffMarket: true,
    });
    expect(mocks.searchFoods).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      item: {
        id: "fdc:123",
        dataOrigin: "usda_foundation",
        dataOriginId: "123",
        name: "Banana",
        brand: null,
        upc: null,
        offMarket: false,
        label: { id: 123 },
      },
    });
  });

  it("fetches a label by UPC and returns not_found for misses", async () => {
    mocks.getFoodByUpc.mockResolvedValue(null);

    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?upc=123-456", {
        headers: {
          authorization: "Bearer test-data-api-key",
        },
      }),
    );

    expect(response.status).toBe(404);
    expect(mocks.getFoodByUpc).toHaveBeenCalledWith({
      upc: "123-456",
      includeOffMarket: false,
    });
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("resolves exact source IDs from GET q before text search", async () => {
    const exactItem = {
      id: "fdc:7090411",
      dataOrigin: "usda_branded",
      dataOriginId: "7090411",
      name: "Exact Food",
      brand: "Example Brand",
      upc: null,
      offMarket: false,
      label: {
        fdcId: 7090411,
      },
    };
    mocks.getFoodById.mockResolvedValue(exactItem);

    const response = await foodsRoute.GET(
      new Request(
        "https://web.example.test/api/foods?q=fdc:7090411",
        {
          headers: {
            authorization: "Bearer test-data-api-key",
          },
        },
      ),
    );

    expect(response.status).toBe(200);
    expect(mocks.getFoodById).toHaveBeenCalledWith({
      id: "fdc:7090411",
      includeOffMarket: false,
    });
    expect(mocks.searchFoods).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      items: [exactItem],
    });
  });

  it("falls back to text search for non-GTIN numeric GET q misses", async () => {
    const searchItem = {
      id: "fdc:search",
      dataOrigin: "usda_branded",
      dataOriginId: "search",
      name: "365 Organic Greek Yogurt",
      brand: "365",
      upc: null,
      offMarket: false,
      label: {},
    };
    mocks.getFoodById.mockResolvedValue(null);
    mocks.searchFoods.mockResolvedValue([searchItem]);

    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?q=365", {
        headers: {
          authorization: "Bearer test-data-api-key",
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getFoodById).toHaveBeenCalledWith({
      id: "fdc:365",
      includeOffMarket: false,
    });
    expect(mocks.searchFoods).toHaveBeenCalledWith({
      q: "365",
      limit: 1,
      includeOffMarket: false,
    });
    await expect(response.json()).resolves.toEqual({
      items: [searchItem],
    });
  });

  it("falls back to text search for GTIN-shaped GET q misses", async () => {
    const searchItem = {
      id: "fdc:search-gtin",
      dataOrigin: "usda_branded",
      dataOriginId: "search-gtin",
      name: "UPC Shaped Search Food",
      brand: null,
      upc: null,
      offMarket: false,
      label: {},
    };
    mocks.getFoodByUpc.mockResolvedValue(null);
    mocks.getFoodById.mockResolvedValue(null);
    mocks.searchFoods.mockResolvedValue([searchItem]);

    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?q=123456789012", {
        headers: {
          authorization: "Bearer test-data-api-key",
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getFoodById).toHaveBeenCalledWith({
      id: "fdc:123456789012",
      includeOffMarket: false,
    });
    expect(mocks.getFoodByUpc).toHaveBeenCalledWith({
      upc: "123456789012",
      includeOffMarket: false,
    });
    expect(mocks.getFoodByUpc.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.getFoodById.mock.invocationCallOrder[0] ?? 0,
    );
    expect(mocks.searchFoods).toHaveBeenCalledWith({
      q: "123456789012",
      limit: 1,
      includeOffMarket: false,
    });
    await expect(response.json()).resolves.toEqual({
      items: [searchItem],
    });
  });

  it("prefers UPC matches for bare digit-only GET q", async () => {
    const exactItem = {
      id: "fdc:123456789012",
      dataOrigin: "usda_sr_legacy",
      dataOriginId: "123456789012",
      name: "Exact FDC Food",
      brand: null,
      upc: null,
      offMarket: false,
      label: {},
    };
    const upcItem = {
      id: "fdc:upc-match",
      dataOrigin: "usda_branded",
      dataOriginId: "upc-match",
      name: "UPC Food",
      brand: null,
      upc: "123456789012",
      offMarket: false,
      label: {},
    };
    mocks.getFoodById.mockResolvedValue(exactItem);
    mocks.getFoodByUpc.mockResolvedValue(upcItem);

    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?q=123456789012", {
        headers: {
          authorization: "Bearer test-data-api-key",
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getFoodByUpc).toHaveBeenCalledWith({
      upc: "123456789012",
      includeOffMarket: false,
    });
    expect(mocks.getFoodById).not.toHaveBeenCalled();
    expect(mocks.searchFoods).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      items: [upcItem],
    });
  });

  it("prefers exact FDC ids for qualified GET q", async () => {
    const exactItem = {
      id: "fdc:123456789012",
      dataOrigin: "usda_sr_legacy",
      dataOriginId: "123456789012",
      name: "Exact FDC Food",
      brand: null,
      upc: null,
      offMarket: false,
      label: {},
    };
    mocks.getFoodById.mockResolvedValue(exactItem);

    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?q=fdc:123456789012", {
        headers: {
          authorization: "Bearer test-data-api-key",
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getFoodById).toHaveBeenCalledWith({
      id: "fdc:123456789012",
      includeOffMarket: false,
    });
    expect(mocks.getFoodByUpc).not.toHaveBeenCalled();
    expect(mocks.searchFoods).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      items: [exactItem],
    });
  });

  it("returns a safe failure payload when the query layer throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.searchFoods.mockRejectedValue(Object.assign(
      new Error("private query must not be logged"),
      { code: "57014" },
    ));

    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?q=yogurt", {
        headers: {
          authorization: "Bearer test-data-api-key",
        },
      }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "foods_api_failed",
    });
    expect(consoleError).toHaveBeenCalledWith("foods_api_failed", {
      databaseErrorCode: "57014",
      durationMs: expect.any(Number),
      errorCode: "foods_api_failed",
      errorType: "Error",
      genericOnly: false,
      includeOffMarket: false,
      limit: 1,
      method: "GET",
      nutritionOnly: false,
      operation: "search",
      queryLength: 6,
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("private query");
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("yogurt");
  });

  it("returns an unconfigured error when contaminant schema is missing", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const error = new Error("product contaminant schema is missing");
    error.name = "ProductContaminantSchemaMissingError";
    mocks.searchFoods.mockRejectedValue(error);

    const response = await foodsRoute.GET(
      new Request("https://web.example.test/api/foods?q=yogurt", {
        headers: {
          authorization: ["Bearer", "test-data-api-key"].join(" "),
        },
      }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "foods_api_unconfigured",
    });
    expect(consoleError).toHaveBeenCalledWith("foods_api_unconfigured", {
      errorName: "ProductContaminantSchemaMissingError",
    });
  });

  it("batch searches labels with one authorized POST", async () => {
    mocks.searchFoods.mockImplementation(async (input: { q: string }) => [
      {
        id: input.q === "yogurt" ? "fdc:123" : "fdc:456",
        dataOrigin: input.q === "yogurt" ? "usda_branded" : "usda_foundation",
        dataOriginId: input.q === "yogurt" ? "123" : "456",
        name: input.q === "yogurt" ? "Greek Yogurt" : "Banana",
        brand: input.q === "yogurt" ? "Example Dairy" : null,
        upc: input.q === "yogurt" ? "123456789012" : null,
        offMarket: false,
        label: {
          nutrients: [
            {
              name: input.q === "yogurt" ? "Protein" : "Potassium",
              value: input.q === "yogurt" ? 10 : 358,
              unit: input.q === "yogurt" ? "g" : "mg",
            },
          ],
        },
      },
    ]);

    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: [" yogurt ", "banana"],
          limit: 99,
          includeOffMarket: true,
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.searchFoods).toHaveBeenCalledTimes(2);
    expect(mocks.searchFoods).toHaveBeenNthCalledWith(1, {
      q: "yogurt",
      limit: 50,
      includeOffMarket: true,
    });
    expect(mocks.searchFoods).toHaveBeenNthCalledWith(2, {
      q: "banana",
      limit: 50,
      includeOffMarket: true,
    });
    await expect(response.json()).resolves.toEqual({
      includeOffMarket: true,
      limit: 50,
      results: [
        {
          query: "yogurt",
          items: [
            {
              id: "fdc:123",
              dataOrigin: "usda_branded",
              dataOriginId: "123",
              name: "Greek Yogurt",
              brand: "Example Dairy",
              upc: "123456789012",
              offMarket: false,
              label: {
                nutrients: [
                  {
                    name: "Protein",
                    value: 10,
                    unit: "g",
                  },
                ],
              },
            },
          ],
        },
        {
          query: "banana",
          items: [
            {
              id: "fdc:456",
              dataOrigin: "usda_foundation",
              dataOriginId: "456",
              name: "Banana",
              brand: null,
              upc: null,
              offMarket: false,
              label: {
                nutrients: [
                  {
                    name: "Potassium",
                    value: 358,
                    unit: "mg",
                  },
                ],
              },
            },
          ],
        },
      ],
    });
  });

  it("projects compact exact and text results in one nutrition-only batch", async () => {
    const exactItem = {
      id: "fdc:7090411",
      dataOrigin: "usda_branded",
      dataOriginId: "7090411",
      name: "Exact Food",
      brand: "Example Brand",
      upc: null,
      offMarket: false,
      label: { fdcId: 7090411 },
    };
    const searchItem = {
      id: "fdc:search",
      dataOrigin: "usda_foundation",
      dataOriginId: "search",
      name: "Search Food",
      brand: null,
      upc: null,
      offMarket: false,
      label: { nutrientsPer100g: [{ name: "Protein", unit: "g", value: 10 }] },
    };
    mocks.getFoodByIds.mockResolvedValue(new Map([[exactItem.id, exactItem]]));
    mocks.searchFoods.mockResolvedValue([searchItem]);

    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: ["fdc:7090411", "yogurt"],
          nutritionOnly: true,
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getFoodByIds).toHaveBeenCalledExactlyOnceWith({
      ids: ["fdc:7090411"],
      includeOffMarket: false,
    });
    expect(mocks.searchFoods).toHaveBeenCalledWith({
      q: "yogurt",
      limit: 1,
      includeOffMarket: false,
    });
    expect(mocks.toFoodNutritionSearchItem).toHaveBeenCalledTimes(2);
    expect(mocks.toFoodNutritionSearchItem).toHaveBeenCalledWith(exactItem);
    expect(mocks.toFoodNutritionSearchItem).toHaveBeenCalledWith(searchItem);
    await expect(response.json()).resolves.toEqual({
      includeOffMarket: false,
      limit: 1,
      nutritionOnly: true,
      results: [
        {
          query: "fdc:7090411",
          items: [
            {
              ...exactItem,
              contaminantSummary: expect.objectContaining({
                status: "no_known_product_tests",
                murphConcernLevel: "unknown",
                observationCount: 0,
              }),
              label: {
                nutrition: { basis: "per_100_g", rows: [] },
                serving: null,
              },
            },
          ],
        },
        {
          query: "yogurt",
          items: [
            {
              ...searchItem,
              contaminantSummary: expect.objectContaining({
                status: "no_known_product_tests",
                murphConcernLevel: "unknown",
                observationCount: 0,
              }),
              label: {
                nutrition: { basis: "per_100_g", rows: [] },
                serving: null,
              },
            },
          ],
        },
      ],
    });
  });

  it("batch lookup resolves exact ids and UPCs before text search", async () => {
    const exactItem = {
      id: "fdc:7090411",
      dataOrigin: "usda_branded",
      dataOriginId: "7090411",
      name: "Exact Food",
      brand: "Example Brand",
      upc: null,
      offMarket: false,
      label: {
        fdcId: 7090411,
      },
    };
    const upcItem = {
      id: "fdc:123456789012",
      dataOrigin: "usda_branded",
      dataOriginId: "123456789012",
      name: "UPC Food",
      brand: null,
      upc: "123456789012",
      offMarket: false,
      label: {},
    };
    const searchItem = {
      id: "fdc:search",
      dataOrigin: "usda_foundation",
      dataOriginId: "search",
      name: "Search Food",
      brand: null,
      upc: null,
      offMarket: false,
      label: {},
    };
    mocks.getFoodByIds.mockResolvedValue(new Map([[exactItem.id, exactItem]]));
    mocks.getFoodById.mockResolvedValue(null);
    mocks.getFoodByUpc.mockImplementation(
      async (input: { upc: string }) =>
        input.upc === "123456789012" ? upcItem : null,
    );
    mocks.searchFoods.mockResolvedValue([searchItem]);

    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: [
            " fdc:7090411 ",
            "123456789012",
            "000000000000",
            "yogurt",
          ],
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getFoodByIds).toHaveBeenCalledExactlyOnceWith({
      ids: ["fdc:7090411", "fdc:000000000000"],
      includeOffMarket: false,
    });
    expect(mocks.getFoodByUpc).toHaveBeenCalledWith({
      upc: "123456789012",
      includeOffMarket: false,
    });
    expect(mocks.getFoodByUpc).toHaveBeenCalledWith({
      upc: "000000000000",
      includeOffMarket: false,
    });
    expect(mocks.getFoodById).not.toHaveBeenCalled();
    expect(mocks.searchFoods).toHaveBeenCalledTimes(2);
    expect(mocks.searchFoods).toHaveBeenCalledWith({
      q: "000000000000",
      limit: 1,
      includeOffMarket: false,
    });
    expect(mocks.searchFoods).toHaveBeenCalledWith({
      q: "yogurt",
      limit: 1,
      includeOffMarket: false,
    });
    await expect(response.json()).resolves.toEqual({
      includeOffMarket: false,
      limit: 1,
      results: [
        {
          query: "fdc:7090411",
          items: [exactItem],
        },
        {
          query: "123456789012",
          items: [upcItem],
        },
        {
          query: "000000000000",
          items: [searchItem],
        },
        {
          query: "yogurt",
          items: [searchItem],
        },
      ],
    });
  });

  it("batch lookup prefers UPC matches for bare digit-only food queries", async () => {
    const exactItem = {
      id: "fdc:123456789012",
      dataOrigin: "usda_sr_legacy",
      dataOriginId: "123456789012",
      name: "Exact FDC Food",
      brand: null,
      upc: null,
      offMarket: false,
      label: {},
    };
    const upcItem = {
      id: "fdc:upc-match",
      dataOrigin: "usda_branded",
      dataOriginId: "upc-match",
      name: "UPC Food",
      brand: null,
      upc: "123456789012",
      offMarket: false,
      label: {},
    };
    mocks.getFoodByIds.mockResolvedValue(new Map([[exactItem.id, exactItem]]));
    mocks.getFoodByUpc.mockResolvedValue(upcItem);

    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: ["123456789012"],
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getFoodByUpc).toHaveBeenCalledWith({
      upc: "123456789012",
      includeOffMarket: false,
    });
    expect(mocks.getFoodById).not.toHaveBeenCalled();
    expect(mocks.searchFoods).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      includeOffMarket: false,
      limit: 1,
      results: [
        {
          query: "123456789012",
          items: [upcItem],
        },
      ],
    });
  });

  it("batch lookup prefers exact FDC ids for qualified food queries", async () => {
    const exactItem = {
      id: "fdc:123456789012",
      dataOrigin: "usda_sr_legacy",
      dataOriginId: "123456789012",
      name: "Exact FDC Food",
      brand: null,
      upc: null,
      offMarket: false,
      label: {},
    };
    mocks.getFoodByIds.mockResolvedValue(new Map([[exactItem.id, exactItem]]));

    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: ["fdc:123456789012"],
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getFoodByIds).toHaveBeenCalledExactlyOnceWith({
      ids: ["fdc:123456789012"],
      includeOffMarket: false,
    });
    expect(mocks.getFoodByUpc).not.toHaveBeenCalled();
    expect(mocks.searchFoods).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      includeOffMarket: false,
      limit: 1,
      results: [
        {
          query: "fdc:123456789012",
          items: [exactItem],
        },
      ],
    });
  });

  it("uses one match per batch query by default", async () => {
    mocks.searchFoods.mockResolvedValue([]);

    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: ["yogurt"],
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.searchFoods).toHaveBeenCalledWith({
      q: "yogurt",
      limit: 1,
      includeOffMarket: false,
    });
    await expect(response.json()).resolves.toEqual({
      includeOffMarket: false,
      limit: 1,
      results: [
        {
          query: "yogurt",
          items: [],
        },
      ],
    });
  });

  it("passes generic-only batch food searches through POST", async () => {
    mocks.searchFoods.mockImplementation(async (input: { q: string }) => [
      {
        id: `fdc:${input.q}`,
        dataOrigin: "usda_foundation",
        dataOriginId: input.q,
        name: input.q,
        brand: null,
        upc: null,
        offMarket: false,
        label: {},
      },
    ]);

    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: ["chicken breast", "spinach"],
          genericOnly: true,
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.searchFoods).toHaveBeenNthCalledWith(1, {
      q: "chicken breast",
      genericOnly: true,
      limit: 1,
      includeOffMarket: false,
    });
    expect(mocks.searchFoods).toHaveBeenNthCalledWith(2, {
      q: "spinach",
      genericOnly: true,
      limit: 1,
      includeOffMarket: false,
    });
    await expect(response.json()).resolves.toMatchObject({
      genericOnly: true,
      includeOffMarket: false,
      limit: 1,
      results: [
        {
          query: "chicken breast",
          items: [
            {
              id: "fdc:chicken breast",
              dataOrigin: "usda_foundation",
            },
          ],
        },
        {
          query: "spinach",
          items: [
            {
              id: "fdc:spinach",
              dataOrigin: "usda_foundation",
            },
          ],
        },
      ],
    });
  });

  it("dedupes trimmed batch queries and maps duplicate results back", async () => {
    const itemForQuery = (query: string) => ({
      id: `fdc:${query}`,
      dataOrigin: "usda_branded",
      dataOriginId: query,
      name: query,
      brand: null,
      upc: null,
      offMarket: false,
      label: {
        query,
      },
    });

    mocks.searchFoods.mockImplementation(async (input: { q: string }) => [
      itemForQuery(input.q),
    ]);

    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: [" yogurt ", "banana", "yogurt", " banana "],
          limit: 2,
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.searchFoods).toHaveBeenCalledTimes(2);
    expect(mocks.searchFoods).toHaveBeenNthCalledWith(1, {
      q: "yogurt",
      limit: 2,
      includeOffMarket: false,
    });
    expect(mocks.searchFoods).toHaveBeenNthCalledWith(2, {
      q: "banana",
      limit: 2,
      includeOffMarket: false,
    });
    await expect(response.json()).resolves.toEqual({
      includeOffMarket: false,
      limit: 2,
      results: [
        {
          query: "yogurt",
          items: [itemForQuery("yogurt")],
        },
        {
          query: "banana",
          items: [itemForQuery("banana")],
        },
        {
          query: "yogurt",
          items: [itemForQuery("yogurt")],
        },
        {
          query: "banana",
          items: [itemForQuery("banana")],
        },
      ],
    });
  });

  it("bounds concurrent batch searches", async () => {
    const releases: Array<() => void> = [];
    let activeSearches = 0;
    let maxActiveSearches = 0;

    mocks.searchFoods.mockImplementation(async (input: { q: string }) => {
      activeSearches += 1;
      maxActiveSearches = Math.max(maxActiveSearches, activeSearches);

      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      releases.push(release);

      await released;
      activeSearches -= 1;

      return [
        {
          id: `fdc:${input.q}`,
          dataOrigin: "usda_branded",
          dataOriginId: input.q,
          name: input.q,
          brand: null,
          upc: null,
          offMarket: false,
          label: {},
        },
      ];
    });

    const responsePromise = foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: Array.from({ length: 7 }, (_, index) => `query ${index}`),
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    try {
      for (const expectedCount of [3, 3, 1]) {
        await waitForStartedSearches(releases, expectedCount);
        expect(maxActiveSearches).toBe(3);

        for (const release of releases.splice(0)) {
          release();
        }
      }

      const response = await responsePromise;

      expect(response.status).toBe(200);
      expect(maxActiveSearches).toBe(3);
      expect(mocks.searchFoods).toHaveBeenCalledTimes(7);
    } finally {
      for (const release of releases.splice(0)) {
        release();
      }

      await responsePromise.catch(() => undefined);
    }
  });

  it("accepts max-sized POST batches and bodies over the old cap", async () => {
    mocks.searchFoods.mockResolvedValue([]);

    const queries = Array.from(
      { length: 50 },
      (_, index) => `query ${index} ${"a".repeat(170)}`,
    );
    const body = JSON.stringify({ queries });

    expect(Buffer.byteLength(body)).toBeGreaterThan(8 * 1024);
    expect(Buffer.byteLength(body)).toBeLessThan(32 * 1024);

    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body,
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.searchFoods).toHaveBeenCalledTimes(50);

    const payload = await response.json();
    expect(payload).toMatchObject({
      includeOffMarket: false,
      limit: 1,
    });
    expect(payload.results).toHaveLength(50);
    expect(payload.results[0]).toEqual({
      query: queries[0],
      items: [],
    });
  });

  it("fails closed when POST authorization is missing", async () => {
    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: ["yogurt"],
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
    expect(mocks.searchFoods).not.toHaveBeenCalled();
  });

  it("rejects malformed POST JSON", async () => {
    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: "{",
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_json" });
    expect(mocks.searchFoods).not.toHaveBeenCalled();
  });

  it("rejects empty or oversized POST query batches", async () => {
    const emptyResponse = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: [" "],
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );
    expect(emptyResponse.status).toBe(400);
    await expect(emptyResponse.json()).resolves.toEqual({ error: "invalid_queries" });

    const oversizedResponse = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: Array.from({ length: 51 }, (_, index) => `query ${index}`),
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );
    expect(oversizedResponse.status).toBe(400);
    await expect(oversizedResponse.json()).resolves.toEqual({ error: "invalid_queries" });
    expect(mocks.searchFoods).not.toHaveBeenCalled();
  });

  it("rejects oversized POST query strings and request bodies", async () => {
    const longQueryResponse = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: ["a".repeat(257)],
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );
    expect(longQueryResponse.status).toBe(400);
    await expect(longQueryResponse.json()).resolves.toEqual({ error: "invalid_queries" });

    const largeBodyResponse = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: ["a".repeat(33 * 1024)],
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );
    expect(largeBodyResponse.status).toBe(413);
    await expect(largeBodyResponse.json()).resolves.toEqual({ error: "payload_too_large" });
    expect(mocks.searchFoods).not.toHaveBeenCalled();
  });

  it("returns a safe failure payload when a batch query throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.searchFoods.mockRejectedValue(new Error("database unavailable"));

    const response = await foodsRoute.POST(
      new Request("https://web.example.test/api/foods", {
        body: JSON.stringify({
          queries: ["yogurt"],
        }),
        headers: {
          authorization: "Bearer test-data-api-key",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "foods_api_failed",
    });
    expect(consoleError).toHaveBeenCalledWith("foods_api_failed", {
      batchConcurrency: 3,
      durationMs: expect.any(Number),
      errorCode: "foods_api_failed",
      errorType: "Error",
      genericOnly: false,
      includeOffMarket: false,
      limit: 1,
      maxQueryLength: 6,
      method: "POST",
      nutritionOnly: false,
      operation: "batch_search",
      queryCount: 1,
      uniqueQueryCount: 1,
    });
  });
});
