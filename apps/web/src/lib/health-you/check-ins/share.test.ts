import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readAcceptedCombine } from "../accepted-answers";
import { readCombineShare } from "./service";

const mocks = vi.hoisted(() => ({
  replica: vi.fn(), wake: vi.fn(), status: vi.fn(), accepted: vi.fn(),
}));
vi.mock("../../device-sync/companion-numbers", async importOriginal => ({
  ...await importOriginal<typeof import("../../device-sync/companion-numbers")>(), loadPublishedCompanionMetricReplica: mocks.replica,
}));
vi.mock("../../health-wins/input-authority", () => ({
  assertPrivateHealthAuthority: async () => {}, withInputAuthority: (_check: unknown, load: () => unknown) => load(),
}));
vi.mock("../../hosted-mailbox/store", async importOriginal => ({
  ...await importOriginal<typeof import("../../hosted-mailbox/store")>(), readHostedMailboxWakeByDedupeKey: mocks.wake,
}));
vi.mock("../../member-actions/outcome", () => ({ readMemberActionStatus: mocks.status }));
vi.mock("../../prisma", () => ({ getPrisma: () => ({}) }));

const memberId = "fixture-member";
const auth = { member: { id: memberId } } as Parameters<typeof readCombineShare>[0];
const id = "3f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f";
const signal = new AbortController().signal;
const combine = (value: number) => ({
  instrument: "combine" as const, instrumentVersion: 1 as const, date: "2032-05-20",
  tests: [{ key: "grip_strength", value }, { key: "pullups_max", value: 7 }, { key: "sitting_rising", value: 9 }],
});
function replica(entities: unknown[], demographics: unknown = { status: "resolved", birthYear: 1994, biologicalSex: "female" }) {
  return { state: "ready", freshness: "stale", client: { replica: {
    generation: 22, sleepTiming: {}, meals: { timeZone: "UTC", days: [] }, demographics, entities,
  } } };
}
const published = (value: number) => ({ family: "assessment", attributes: { checkIn: { id, date: "2032-05-20", response: combine(value) } } });
const requested = (response: unknown) => ({
  kind: "member.action.requested", userId: memberId, eventId: `member.action.requested:${id}`,
  request: { actionId: id, requestedAt: "2032-05-20T18:00:00.000Z", schemaVersion: 1, action: { kind: "assessment.respond", version: 1, response } },
});

beforeEach(() => mocks.status.mockResolvedValue({ actionId: id, schemaVersion: 1, status: "pending" }));
afterEach(() => vi.resetAllMocks());

it("shares the published session, ranked against the member's group without the age band", async () => {
  mocks.replica.mockResolvedValue(replica([published(41)]));
  const share = await readCombineShare(auth, id, signal);
  expect(mocks.wake).not.toHaveBeenCalled();
  expect(share?.session).toMatchObject({ id, date: "2032-05-20", against: "women of similar age" });
  expect(share?.session.tests.map(test => [test.key, test.part])).toEqual(
    [["grip_strength", "strength"], ["pullups_max", "strength"], ["sitting_rising", "movement"]]);
  expect(share?.session.tests[0]).toMatchObject({ value: 41, label: expect.stringMatching(/^Top \d+%$/u) });
  expect(share?.session).not.toHaveProperty("years");
});

it("reads a session still waiting in the mailbox, and none another member or a rejection holds", async () => {
  mocks.replica.mockResolvedValue(replica([], null));
  mocks.wake.mockResolvedValue(requested(combine(28)));
  const share = await readCombineShare(auth, id, signal);
  expect(mocks.wake).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: `member.action.requested:${id}`, userId: memberId }));
  expect(share?.session).toMatchObject({ against: null, rank: null });
  expect(share?.session.tests[0]).toMatchObject({ value: 28 });
  expect(share?.session.tests[0]).not.toHaveProperty("percentile");

  mocks.status.mockResolvedValueOnce({ actionId: id, schemaVersion: 1, status: "rejected", reason: "fixture" });
  await expect(readCombineShare(auth, id, signal)).resolves.toBeNull();
  mocks.wake.mockResolvedValueOnce({ ...requested(combine(28)), userId: "fixture-other" });
  await expect(readAcceptedCombine(memberId, id)).resolves.toBeNull();
  mocks.wake.mockResolvedValueOnce(requested({ instrument: "you-answer", instrumentVersion: 1, answer: { key: "fixture", value: 1 } }));
  await expect(readAcceptedCombine(memberId, id)).resolves.toBeNull();
  mocks.wake.mockResolvedValueOnce(null);
  await expect(readCombineShare(auth, id, signal)).resolves.toBeNull();
});
