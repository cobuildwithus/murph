import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type OpenAI from "openai";
import { correctedDoctorName, doctorNameFixApplies, doctorNameFixHash, doctorNameFixQuestion, fixDoctorName, pickedDoctorName,
  DOCTOR_NAME_FIX_MODEL } from "../src/lib/clinical-records/doctor-name-fix";
import { parseDoctorQuery } from "../src/lib/clinical-records/doctor-query";
import { oneEditSpellings } from "../src/lib/clinical-records/doctor-directory";

const mocks = vi.hoisted(() => ({ candidates: vi.fn(), cache: vi.fn(), upsert: vi.fn(), consume: vi.fn(), post: vi.fn() }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({ clinicalDoctorLookupCache: { findUnique: mocks.cache, upsert: mocks.upsert } }) }));
vi.mock("../src/lib/better-auth/rate-limit", () => ({ hostedAuthRateLimitStorage: () => ({ consume: mocks.consume }) }));
vi.mock("../src/lib/clinical-records/doctor-directory", async importOriginal => ({
  ...await importOriginal<typeof import("../src/lib/clinical-records/doctor-directory")>(), readDoctorNameCandidates: mocks.candidates }));

const candidates = [
  { normalizedName: "marin juniper vale", normalizedLastName: "vale", displayName: "Dr. Marin Juniper Vale, MD", primarySpecialty: "Internal Medicine", city: "Sampleton", state: "MA" },
  { normalizedName: "marion vail", normalizedLastName: "vail", displayName: "Marion Vail, NP", primarySpecialty: null, city: "Hillstead", state: "MA" },
];
const query = parseDoctorQuery({ query: "marin vael", state: "MA" });
const vale = { name: "marin vale", lastName: "vale" };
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
  it("spells every surname one edit away, without the typed one", () => {
    const spellings = oneEditSpellings("vael");
    for (const near of ["vale", "val", "vaels", "veal", "ael", "vail"]) expect(spellings).toContain(near);
    expect(spellings).not.toContain("vael");
    expect(new Set(spellings).size).toBe(spellings.length);
    // Drops, swaps, changes and additions: a few hundred keys for a long surname.
    expect(oneEditSpellings("marlowe").length).toBeLessThan(450);
  });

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

  it("fixes the typed name's spelling from the picked doctor, not the doctor's whole name", () => {
    const doctor = (name: string, lastName: string) => ({ normalizedName: name, normalizedLastName: lastName });
    expect(correctedDoctorName("marin vael", doctor("marin juniper vale", "vale"))).toBe("marin vale");
    expect(correctedDoctorName("juniper vael", doctor("marin juniper vale", "vale"))).toBe("juniper vale");
    expect(correctedDoctorName("jnuiper vael", doctor("marin juniper vale", "vale"))).toBe("juniper vale");
    expect(correctedDoctorName("jonathon marlw", doctor("jonathan q marlow", "marlow"))).toBe("jonathan marlow");
    expect(correctedDoctorName("peggy lindqvist", doctor("margaret a lindqvist", "lindqvist"))).toBe("margaret lindqvist");
    // A typed word is never corrected to a bare initial.
    expect(correctedDoctorName("jo lindqvist", doctor("margaret j lindqvist", "lindqvist"))).toBe("margaret lindqvist");
    expect(correctedDoctorName("jon marlw", doctor("jonathan q marlow", "marlow"))).toBe("jonathan marlow");
    expect(correctedDoctorName("elena cruz", doctor("elena de la cruz", "de la cruz"))).toBe("elena de la cruz");
  });

  it("takes a correction only above the bar, pooling doctors who correct the same way, and tells a malformed answer from none", () => {
    expect(pickedDoctorName(answer("d0", 0.9), candidates, "marin vael")).toBe("marin vale");
    expect(pickedDoctorName(answer("d1", 0.55), candidates, "marin vael")).toBeNull();
    expect(pickedDoctorName(answer("none", 0.9), candidates, "marin vael")).toBeNull();
    expect(pickedDoctorName(answer("d7", 0.9), candidates, "marin vael")).toBeNull();
    expect(pickedDoctorName({ answers: [] }, candidates, "marin vael")).toBeUndefined();
    expect(pickedDoctorName("not json", candidates, "marin vael")).toBeUndefined();
    const marlows = ["jonathan q marlow", "jonathan r marlow", "joanna marlow"].map(name => ({ ...candidates[0]!, normalizedName: name, normalizedLastName: "marlow" }));
    const split = { answers: [{ type: "choice", name: "doctor", probabilities: [
      { value: "d0", probability: 0.35 }, { value: "d1", probability: 0.3 }, { value: "d2", probability: 0.2 }, { value: "none", probability: 0.15 }] }] };
    expect(pickedDoctorName(split, marlows, "jonathon marlw")).toBe("jonathan marlow");
  });

  it("asks once within the member's allowance and shares the completed answer", async () => {
    expect(await fixDoctorName(query, "synthetic-member", { client })).toEqual(vale);
    expect(mocks.candidates).toHaveBeenCalledExactlyOnceWith({ name: "marin vael", lastName: "vael", state: "MA" });
    expect(mocks.consume).toHaveBeenCalledExactlyOnceWith("clinical-doctor-name:day:synthetic-member", { max: 30, window: 86_400 });
    const [path, request] = mocks.post.mock.calls[0]!;
    expect(path).toBe("/decisions");
    expect(JSON.stringify(request.body)).not.toContain("synthetic-member");
    const write = mocks.upsert.mock.calls[0]![0];
    expect(write.where.queryHash).toBe(doctorNameFixHash("marin vael", candidates));
    expect(write.create).toMatchObject({ status: "matched", result: { version: 1, kind: "doctor_name", name: "marin vale" } });
    expect(write.create.expiresAt.getTime() - Date.now()).toBeGreaterThan(13.9 * 86_400_000);
    expect(JSON.stringify(write)).not.toContain("synthetic-member");

    mocks.post.mockResolvedValue(answer("none", 0.95));
    expect(await fixDoctorName(query, "synthetic-member", { client })).toBeNull();
    expect(mocks.upsert.mock.calls[1]![0].create).toMatchObject({ status: "not_found", result: { name: null } });

    // A correction that changes nothing is none.
    mocks.post.mockResolvedValue(answer("d0", 0.9));
    expect(await fixDoctorName(parseDoctorQuery({ query: "marin vale", state: "MA" }), "synthetic-member", { client })).toBeNull();
    expect(mocks.upsert.mock.calls[2]![0].create).toMatchObject({ status: "not_found", result: { name: null } });

    // The directory's surname comes back whole, so a several-word surname is searched as one.
    mocks.candidates.mockResolvedValue([{ ...candidates[0]!, normalizedName: "elena m de la cruz", normalizedLastName: "de la cruz" }]);
    expect(await fixDoctorName(parseDoctorQuery({ query: "elena cruz", state: "MA" }), "synthetic-member", { client }))
      .toEqual({ name: "elena de la cruz", lastName: "de la cruz" });
  });

  it("uses a fresh shared answer only while that name is still a candidate", async () => {
    const fresh = (name: string | null) => ({ expiresAt: new Date(Date.now() + 60_000), result: { version: 1, kind: "doctor_name", name } });
    mocks.cache.mockResolvedValue(fresh("marin vale"));
    expect(await fixDoctorName(query, "synthetic-member")).toEqual(vale);
    mocks.cache.mockResolvedValue(fresh("marin juniper vale"));
    expect(await fixDoctorName(query, "synthetic-member")).toBeNull();
    mocks.cache.mockResolvedValue(fresh("someone removed"));
    expect(await fixDoctorName(query, "synthetic-member")).toBeNull();
    expect(mocks.consume).not.toHaveBeenCalled(); expect(mocks.post).not.toHaveBeenCalled();
    // An expired or foreign record is asked again.
    mocks.cache.mockResolvedValue({ ...fresh("marin vale"), expiresAt: new Date(0) });
    expect(await fixDoctorName(query, "synthetic-member", { client })).toEqual(vale);
    mocks.cache.mockResolvedValue({ expiresAt: new Date(Date.now() + 60_000), result: { version: 2, doctors: [] } });
    expect(await fixDoctorName(query, "synthetic-member", { client })).toEqual(vale);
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
    expect(await fixDoctorName(query, "synthetic-member", { client })).toEqual(vale);
  });
});
