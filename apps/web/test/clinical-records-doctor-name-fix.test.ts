import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type OpenAI from "openai";
import { doctorNameFixApplies, doctorNameFixHash, doctorNameFixQuestion, fixDoctorName, pickedDoctorName, DOCTOR_NAME_FIX_MODEL } from "../src/lib/clinical-records/doctor-name-fix";
import { parseDoctorQuery } from "../src/lib/clinical-records/doctor-query";

const mocks = vi.hoisted(() => ({ candidates: vi.fn(), cache: vi.fn(), upsert: vi.fn(), consume: vi.fn(), post: vi.fn() }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({ clinicalDoctorLookupCache: { findUnique: mocks.cache, upsert: mocks.upsert } }) }));
vi.mock("../src/lib/better-auth/rate-limit", () => ({ hostedAuthRateLimitStorage: () => ({ consume: mocks.consume }) }));
vi.mock("../src/lib/clinical-records/doctor-directory", () => ({ readDoctorNameCandidates: mocks.candidates }));

const candidates = [
  { normalizedName: "marin juniper vale", displayName: "Dr. Marin Juniper Vale, MD", primarySpecialty: "Internal Medicine", city: "Sampleton", state: "MA" },
  { normalizedName: "marion vail", displayName: "Marion Vail, NP", primarySpecialty: null, city: "Hillstead", state: "MA" },
];
const query = parseDoctorQuery({ query: "marin vael", state: "MA" });
const client = { post: mocks.post } as unknown as OpenAI;
const answer = (value: string, probability: number) => ({ answers: [{ type: "choice", name: "doctor", probabilities: [
  { value, probability }, { value: "none", probability: 1 - probability }] }] });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.candidates.mockResolvedValue(candidates); mocks.cache.mockResolvedValue(null); mocks.upsert.mockResolvedValue({});
  mocks.consume.mockResolvedValue({ allowed: true }); mocks.post.mockResolvedValue(answer("d0", 0.9));
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("doctor name repair", () => {
  it("asks only about safe whole names", () => {
    expect(doctorNameFixApplies(query)).toBe(true);
    for (const typed of ["vael", "marin va", "marin vael my cancer doctor"]) expect(doctorNameFixApplies(parseDoctorQuery({ query: typed }))).toBe(false);
  });

  it("asks Luna to pick among directory names, with only the typed name and public directory facts", () => {
    const question = doctorNameFixQuestion("marin vael", candidates);
    expect(question.model).toBe(DOCTOR_NAME_FIX_MODEL);
    expect(question.questions[0]!.choices).toEqual([
      { value: "d0", description: "Dr. Marin Juniper Vale, MD, Internal Medicine, Sampleton, MA" },
      { value: "d1", description: "Marion Vail, NP, Hillstead, MA" },
      { value: "none", description: "none of these" },
    ]);
  });

  it("takes a pick only above the bar, and tells a malformed answer from none", () => {
    expect(pickedDoctorName(answer("d0", 0.9), candidates)).toBe("marin juniper vale");
    expect(pickedDoctorName(answer("d1", 0.55), candidates)).toBeNull();
    expect(pickedDoctorName(answer("none", 0.9), candidates)).toBeNull();
    expect(pickedDoctorName(answer("d7", 0.9), candidates)).toBeNull();
    expect(pickedDoctorName({ answers: [] }, candidates)).toBeUndefined();
    expect(pickedDoctorName("not json", candidates)).toBeUndefined();
  });

  it("asks once within the member's allowance and shares the completed answer", async () => {
    expect(await fixDoctorName(query, "synthetic-member", { client })).toBe("marin juniper vale");
    expect(mocks.candidates).toHaveBeenCalledExactlyOnceWith({ name: "marin vael", lastName: "vael", state: "MA" });
    expect(mocks.consume).toHaveBeenCalledExactlyOnceWith("clinical-doctor-name:day:synthetic-member", { max: 30, window: 86_400 });
    const [path, request] = mocks.post.mock.calls[0]!;
    expect(path).toBe("/decisions");
    expect(JSON.stringify(request.body)).not.toContain("synthetic-member");
    const write = mocks.upsert.mock.calls[0]![0];
    expect(write.where.queryHash).toBe(doctorNameFixHash("marin vael", candidates));
    expect(write.create).toMatchObject({ status: "matched", result: { version: 1, kind: "doctor_name", name: "marin juniper vale" } });
    expect(write.create.expiresAt.getTime() - Date.now()).toBeGreaterThan(13.9 * 86_400_000);
    expect(JSON.stringify(write)).not.toContain("synthetic-member");

    mocks.post.mockResolvedValue(answer("none", 0.95));
    expect(await fixDoctorName(query, "synthetic-member", { client })).toBeNull();
    expect(mocks.upsert.mock.calls[1]![0].create).toMatchObject({ status: "not_found", result: { name: null } });
  });

  it("uses a fresh shared answer only while that name is still a candidate", async () => {
    const fresh = (name: string | null) => ({ expiresAt: new Date(Date.now() + 60_000), result: { version: 1, kind: "doctor_name", name } });
    mocks.cache.mockResolvedValue(fresh("marin juniper vale"));
    expect(await fixDoctorName(query, "synthetic-member")).toBe("marin juniper vale");
    mocks.cache.mockResolvedValue(fresh("someone removed"));
    expect(await fixDoctorName(query, "synthetic-member")).toBeNull();
    expect(mocks.consume).not.toHaveBeenCalled(); expect(mocks.post).not.toHaveBeenCalled();
    // An expired or foreign record is asked again.
    mocks.cache.mockResolvedValue({ ...fresh("marin juniper vale"), expiresAt: new Date(0) });
    expect(await fixDoctorName(query, "synthetic-member", { client })).toBe("marin juniper vale");
    mocks.cache.mockResolvedValue({ expiresAt: new Date(Date.now() + 60_000), result: { version: 2, doctors: [] } });
    expect(await fixDoctorName(query, "synthetic-member", { client })).toBe("marin juniper vale");
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it("treats every failure as a miss and keeps none of them", async () => {
    expect(await fixDoctorName(parseDoctorQuery({ query: "vael" }), "synthetic-member", { client })).toBeNull();
    mocks.candidates.mockResolvedValueOnce([]);
    expect(await fixDoctorName(query, "synthetic-member", { client })).toBeNull();
    expect(mocks.cache).not.toHaveBeenCalled();

    vi.stubEnv("OPENAI_API_KEY", "");
    expect(await fixDoctorName(query, "synthetic-member")).toBeNull();
    mocks.consume.mockResolvedValueOnce({ allowed: false });
    expect(await fixDoctorName(query, "synthetic-member", { client })).toBeNull();
    mocks.post.mockRejectedValueOnce(new Error("timed out"));
    expect(await fixDoctorName(query, "synthetic-member", { client })).toBeNull();
    mocks.post.mockResolvedValueOnce({ answers: "malformed" });
    expect(await fixDoctorName(query, "synthetic-member", { client })).toBeNull();
    mocks.cache.mockRejectedValueOnce(new Error("offline"));
    expect(await fixDoctorName(query, "synthetic-member", { client })).toBeNull();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.post).toHaveBeenCalledTimes(2);

    // A lost cache write still answers.
    mocks.upsert.mockRejectedValueOnce(new Error("offline"));
    expect(await fixDoctorName(query, "synthetic-member", { client })).toBe("marin juniper vale");
  });
});
