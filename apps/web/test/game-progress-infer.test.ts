import OpenAI from "openai";
import { afterEach, describe, expect, it, vi } from "vitest";
import cases from "./fixtures/progress-inference.json";
import {
  checkedMeasure, INFERENCE_INSTRUCTIONS, inferenceText, inferTask, needsTaskReinference, normalizeTask,
  TASK_INFERENCE_VERSION, type InferredMeasure,
} from "../src/lib/game/progress/infer";

const checks = (values: number[]) => ({ answers: ["amount", "stated", "activity"].map((name, i) => ({ name, type: "predicate", probability: values[i] })) });
afterEach(() => vi.restoreAllMocks());

describe("Progress task inference", () => {
  it.each(cases)("accepts explicit evidence or stable days for $id", item => {
    const expected = item.expected as InferredMeasure;
    expect(checkedMeasure({ text: normalizeTask(item.text), kind: "photo" }, expected, checks([1, 1, 1]))).toEqual(expected);
  });
  it.each([
    ["15min yoga", "15 min yoga"],
    ["10-min stretching", "10 min stretching"],
    ["30sec planks", "30 sec planks"],
    ["1.5hrs walking", "1.5 hrs walking"],
    ["5km run", "5 km run"],
    ["2mi walk", "2 mi walk"],
    ["10,000steps", "10,000 steps"],
    ["50pushups", "50 pushups"],
    ["20pull-ups", "20 pull-ups"],
    ["10-15 min stretching", "10-15 min stretching"],
    ["Run at 7am", "run at 7am"],
    ["Lights out by 11pm", "lights out by 11pm"],
    ["No 10min runs", "no 10 min runs"],
  ] as const)("separates compact units for inference without altering non-unit forms: %s", (raw, expected) => {
    expect(inferenceText(raw)).toBe(expected);
  });
  it.each([[0.49, 1, 1], [1, 0.49, 1], [1, 1, 0.49]])("rejects a low decision probability %j", (...values) => {
    expect(checkedMeasure({ text: "100 pushups", kind: "photo" }, { quantity: 100, unit: "reps", name: "pushups" }, checks(values)))
      .toEqual({ quantity: null, unit: "days", name: "pushups" });
  });
  it("never accepts invented digits or an incomplete decision set", () => {
    const proposed: InferredMeasure = { quantity: 100, unit: "reps", name: "pushups" };
    expect(checkedMeasure({ text: "twenty pushups", kind: "photo" }, proposed, checks([1, 1, 1])).unit).toBe("days");
    expect(checkedMeasure({ text: "10min yoga", kind: "photo" }, { quantity: 600, unit: "seconds", name: "yoga" }, checks([1, 1, 1])).unit).toBe("days");
    expect(() => checkedMeasure({ text: "100 pushups", kind: "photo" }, proposed, { answers: checks([1, 1, 1]).answers.slice(1) })).toThrow();
    expect(() => checkedMeasure({ text: "100 pushups", kind: "photo" }, proposed, { answers: [checks([1])["answers"][0], ...checks([1])["answers"].slice(0, 2)] })).toThrow();
  });
  it("accepts exact k-thousands shorthand without decimal drift", () => {
    expect(checkedMeasure({ text: "1.14k steps", kind: "photo" }, { quantity: 1140, unit: "steps", name: "steps" }, checks([1, 1, 1])))
      .toEqual({ quantity: 1140, unit: "steps", name: "steps" });
    expect(checkedMeasure({ text: "run 5k", kind: "photo" }, { quantity: 5, unit: "km", name: "run" }, checks([1, 1, 1])))
      .toEqual({ quantity: 5, unit: "km", name: "run" });
  });
  it("makes exactly one Responses and one Decisions call with normalized compact text, retries and storage disabled", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const client = new OpenAI({ apiKey: "synthetic", maxRetries: 0, fetch: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json(String(url).endsWith("/decisions") ? checks([1, 1, 1]) : {
        status: "completed", output_text: JSON.stringify({ quantity: 15, unit: "minutes", name: "yoga" }), output: [],
      });
    } });
    expect(await inferTask({ text: "15min yoga", kind: "photo" }, client)).toEqual({ quantity: 15, unit: "minutes", name: "yoga" });
    expect(calls).toHaveLength(2);
    expect(calls[0].body).toMatchObject({ store: false, model: "gpt-6-luna", input: JSON.stringify({ text: "15 min yoga", kind: "photo" }) });
    expect(calls[1].url).toContain("/decisions");
    expect(calls[1].body.input).toBe(JSON.stringify({ text: "15 min yoga", kind: "photo", proposed: { quantity: 15, unit: "minutes", name: "yoga" } }));
    expect(INFERENCE_INSTRUCTIONS).not.toContain("Do not infer quantities from photos or heart rate.");
  });
  it("reclassifies only uncached phrases and legacy digit-bearing days rows without a per-day override", () => {
    const legacyDays = { quantity: null, unit: "days" as const, name: "yoga" };
    const currentDays = { ...legacyDays, v: TASK_INFERENCE_VERSION };
    const legacyMinutes = { quantity: 15, unit: "minutes" as const, name: "yoga" };
    expect(needsTaskReinference("15min yoga", undefined, false)).toBe(true);
    expect(needsTaskReinference("15min yoga", legacyDays, false)).toBe(true);
    expect(needsTaskReinference("15min yoga", legacyDays, true)).toBe(false);
    expect(needsTaskReinference("15min yoga", currentDays, false)).toBe(false);
    expect(needsTaskReinference("15min yoga", legacyMinutes, false)).toBe(false);
    expect(needsTaskReinference("Morning yoga", legacyDays, false)).toBe(false);
  });
  it("leaves provider failures unresolved, without logging or retrying", async () => {
    const fetch = vi.fn(async () => Response.json({ error: { message: "synthetic provider body" } }, { status: 503 }));
    const client = new OpenAI({ apiKey: "synthetic", fetch });
    const log = vi.spyOn(console, "error");
    expect(await inferTask({ text: "100 pushups", kind: "photo" }, client)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });
  it.each([1e308, 10_001, 10_000, 1.5])("bounds the provider quantity once: %s", async quantity => {
    const fetch = vi.fn(async (url: RequestInfo | URL) => Response.json(String(url).endsWith("/decisions") ? checks([1, 1, 1]) : {
      status: "completed", output: [], output_text: JSON.stringify({ quantity, unit: "miles", name: "walk" }),
    }));
    const result = await inferTask({ text: `${quantity} miles`, kind: "photo" }, new OpenAI({ apiKey: "synthetic", fetch }));
    expect(result).toEqual(quantity > 10_000 ? null : { quantity, unit: "miles", name: "walk" });
    expect(fetch).toHaveBeenCalledTimes(quantity > 10_000 ? 1 : 2);
  });
});
