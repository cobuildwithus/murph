import { describe, expect, it } from "vitest";
import { offset } from "../engine/model";
import { clock, easier, mondayOf, stepUp, week, type Facts, type Spec } from "./catalog";
import { reminderText } from "./reminders";
import { commitmentDetail, commitmentIdeas, commitmentRows, type Commitment } from "./page";
import { nextReminder } from "./store";

// 2033-06-16 is a Thursday: this week began Monday the 13th, last week on the 6th.
const asOf = "2033-06-16";
const from = offset(asOf, -181);
const empty = () => Array<number | null>(182).fill(null);

function facts(fill: (f: Facts) => void = () => {}): Facts {
  const f: Facts = {
    asOf, from, steps: empty(), rhr: empty(), sleep: empty(), hrv: empty(), zone2: empty(), bedtime: empty(),
    runs: [], lifts: [], workouts: true, offers: [],
  };
  fill(f);
  return f;
}
function set(series: (number | null)[], date: string, value: number) {
  series[(Date.parse(date) - Date.parse(from)) / 86_400_000] = value;
}
function item(spec: Spec, startedOn = "2033-06-13", taps: string[] = []): Commitment {
  return { id: "c-" + spec.idea, spec, startedOn, endsOn: null, pausedUntil: null, taps: new Set(taps) };
}

describe("step up from last week", () => {
  it("adds fifteen minutes of zone 2 to last week's, from at least thirty", () => {
    const f = facts((f) => {
      set(f.zone2, "2033-06-07", 20);
      set(f.zone2, "2033-06-10", 10);
    });
    expect(stepUp("zone2", f)).toEqual({ idea: "zone2", goal: 45, threshold: null, last: 30 });
    expect(stepUp("zone2", facts())).toBeNull();
  });

  it("asks for one more run, and nothing past five", () => {
    expect(stepUp("runs", facts((f) => { f.runs = ["2033-06-08"]; }))).toMatchObject({ goal: 2, last: 1 });
    expect(stepUp("runs", facts((f) => { f.runs = Array(5).fill("2033-06-08"); }))).toBeNull();
    expect(stepUp("runs", facts((f) => { f.workouts = false; }))).toBeNull();
  });

  it("leaves strength alone for someone already lifting twice most weeks", () => {
    const lifting = facts((f) => {
      f.lifts = ["2033-05-16", "2033-05-18", "2033-05-23", "2033-05-25", "2033-05-30", "2033-06-01"];
    });
    expect(stepUp("strength", lifting)).toBeNull();
    expect(stepUp("strength", facts((f) => { f.lifts = ["2033-06-07"]; }))).toMatchObject({ goal: 2, last: 1 });
  });

  it("sets the steps mark a thousand over the usual day, rounded up", () => {
    const f = facts((f) => {
      for (let n = 1; n <= 14; n++) set(f.steps, offset(asOf, -n), 6400);
      set(f.steps, "2033-06-08", 9000);
    });
    expect(stepUp("steps", f)).toEqual({ idea: "steps", goal: 5, threshold: 8000, last: 1 });
  });

  it("moves bedtime half an hour earlier than the usual night", () => {
    const f = facts((f) => {
      // 11:50 pm, as minutes after noon.
      for (let n = 1; n <= 14; n++) set(f.bedtime, offset(asOf, -n), 710);
    });
    const offer = stepUp("bedtime", f)!;
    expect(offer).toMatchObject({ threshold: 660, last: 0, goal: 3 });
    expect(clock(offer.threshold!)).toBe("11");
    expect(clock(720)).toBe("midnight");
    expect(clock(750)).toBe("12:30");
  });

  it("offers tap ideas at their own goal with nothing to compare", () => {
    expect(stepUp("glasses", facts())).toEqual({ idea: "glasses", goal: 4, threshold: null, last: null });
  });
});

describe("counting a week", () => {
  it("counts step days at the mark and taps on their own days", () => {
    const f = facts((f) => {
      set(f.steps, "2033-06-13", 8100);
      set(f.steps, "2033-06-14", 7900);
      set(f.steps, "2033-06-15", 8000);
    });
    const steps = week(f, { idea: "steps", goal: 5, threshold: 8000, weeks: null }, mondayOf(asOf), new Set());
    expect(steps).toEqual({ count: 2, done: [true, false, true, false, false, false, false] });
    const taps = week(null, { idea: "sauna", goal: 2, threshold: null, weeks: null }, "2033-06-13", new Set(["2033-06-14"]));
    expect(taps.count).toBe(1);
  });

  it("steps down to an easier goal until the floor", () => {
    expect(easier({ idea: "runs", goal: 2, threshold: null, weeks: 3 })).toEqual({ idea: "runs", goal: 1, threshold: null, weeks: null });
    expect(easier({ idea: "runs", goal: 1, threshold: null, weeks: null })).toBeNull();
    expect(easier({ idea: "steps", goal: 5, threshold: 8000, weeks: null })).toMatchObject({ threshold: 7000 });
    expect(easier({ idea: "bedtime", goal: 4, threshold: 660, weeks: null })).toMatchObject({ threshold: 690 });
  });
});

describe("the page", () => {
  it("shows a watched number on the row only once it moved the right way", () => {
    const f = facts((f) => {
      for (let n = 0; n < 14; n++) set(f.rhr, offset("2033-05-30", -n - 1), 61);
      for (let n = 0; n < 7; n++) set(f.rhr, offset(asOf, -n), 59);
    });
    const runs = item({ idea: "runs", goal: 2, threshold: null, weeks: 3 }, "2033-05-30");
    const [row] = commitmentRows([runs], { ...f, runs: ["2033-06-14"] }, asOf);
    expect(row).toMatchObject({ kind: "commitment", title: "2 runs", text: "1 of 2", progress: 0.5 });
    expect(row.kind === "commitment" && row.watch).toEqual({ text: "Resting heart rate 59", words: "down from 61 on May 30", soFar: "RHR down 2 bpm" });
    const worse = facts((f) => { for (let n = 0; n < 21; n++) set(f.rhr, offset(asOf, -n), n < 7 ? 63 : 61); });
    const [quiet] = commitmentRows([runs], worse, asOf);
    expect(quiet.kind === "commitment" && quiet.watch).toBeNull();
  });

  it("uses the final Sunday for the outcome and only counts dates inside the term", () => {
    const start = "2033-05-25", end = "2033-06-12";
    const goal = { ...item({ idea: "runs", goal: 3, threshold: null, weeks: 8 }, start), endsOn: end };
    const f = facts(f => {
      f.runs = [offset(start, -1), start, end, end, offset(end, 1)];
      for (let i = 1; i <= 3; i++) set(f.rhr, offset(start, -i), 69);
      for (let i = 0; i < 3; i++) set(f.rhr, offset(end, -i), 65);
      set(f.rhr, offset(end, 1), 91);
    });
    const detail = commitmentDetail(goal, f, asOf, "off");
    expect(detail.finished).toEqual({ total: 3, label: "runs", weeks: 3, watch: "RHR down 4 bpm" });
    expect(detail.watch?.soFar).toBe(detail.finished?.watch);
    expect(commitmentDetail(goal, f, end, "off").finished).toBeUndefined();
    set(f.rhr, end, 95);
    expect(commitmentDetail(goal, f, asOf, "off").watch?.better).toBe(false);
    expect(commitmentDetail(goal, f, asOf, "off").finished).not.toHaveProperty("watch");
    f.rhr.fill(null);
    set(f.rhr, end, 51);
    expect(commitmentDetail(goal, f, asOf, "off").watch).toBeNull();
  });

  it("shows applicable progress, distance and completion on the weekly rows", () => {
    const steps = item({ idea: "steps", goal: 4, threshold: 7000, weeks: null });
    const run = item({ idea: "runs", goal: 1, threshold: null, weeks: null });
    const tap = { ...item({ idea: "glasses", goal: 4, threshold: null, weeks: null }, asOf, [asOf]), endsOn: "2033-07-03" };
    const f = facts(f => {
      set(f.steps, asOf, 6381);
      f.runs = [asOf];
      f.runMeters = { [asOf]: 5794 };
    });
    const [s, r, t] = commitmentRows([steps, run, tap], f, asOf);
    expect(s).toMatchObject({ tap: false, today: "6,381 so far", doneToday: false });
    expect(r).toMatchObject({ tap: false, today: "3.6 miles today", doneToday: true });
    expect(r).not.toHaveProperty("easier");
    expect(r).not.toHaveProperty("endsOn");
    expect(t).toMatchObject({ tap: true, doneToday: true, endsOn: tap.endsOn, easier: "Red light glasses on 3 nights" });
    expect(t).not.toHaveProperty("today");
    expect(commitmentRows([run], facts(), asOf)[0]).not.toHaveProperty("today");
  });

  it("lists ideas not started or put off, the ones worth the most first", () => {
    const f = facts((f) => {
      f.offers = [
        { idea: "zone2", goal: 45, threshold: null, weeks: 2, last: 30 },
        { idea: "steps", goal: 5, threshold: 8000, weeks: 3, last: 1 },
        { idea: "runs", goal: 2, threshold: null, weeks: 1, last: 1 },
        { idea: "glasses", goal: 4, threshold: null, weeks: null, last: null },
      ];
    });
    const started = [item({ idea: "runs", goal: 2, threshold: null, weeks: 1 })];
    const ideas = commitmentIdeas(f, started, new Set(["zone2"]));
    expect(ideas.map((i) => i.key)).toEqual(["steps", "glasses"]);
    expect(ideas[0]).toMatchObject({
      hint: "Days with 8k steps or more.", weeks: 3, counts: "Your watch counts it",
      plan: { last: 1, goal: 5, lastText: "1 day", goalText: "5 days" },
      texts: {
        monday: "New week: 8k steps on 5 days (1 last week).",
        thursday: "Halfway through the week: 2 of 5 days at 8k steps so far.",
      },
    });
    expect(ideas[1]).toMatchObject({
      weeks: null, good: "For sleep", counts: "Tap Done each night", plan: { last: null, goalText: "4 nights" },
      texts: {
        monday: "New week: red light glasses on 4 nights.",
        thursday: "Halfway through the week: red light glasses on 1 of 4 nights so far.",
      },
    });
    // Without the member's numbers, only what a tap can count.
    expect(commitmentIdeas(null, [], new Set()).map((i) => i.key)).toEqual(["noDrinks", "glasses", "sauna", "daylight", "breathing"]);
  });

  it("draws zone 2 in minutes and steps as bars against the mark", () => {
    const f = facts((f) => {
      set(f.zone2, "2033-06-14", 20);
      set(f.steps, "2033-06-13", 9100);
      set(f.steps, "2033-06-14", 6200);
    });
    const zone2 = commitmentDetail(item({ idea: "zone2", goal: 45, threshold: null, weeks: 3 }), f, asOf, "on");
    expect(zone2).toMatchObject({
      title: "Zone 2 cardio", figure: { big: "20 min", small: "of 45 this week" },
      days: ["rest", "done", "rest", "today", "rest", "rest", "rest"], bars: null, gain: 3, tap: false,
      weeks: [{ label: "Jun 13", count: 20 }], share: "20 of 45 min of zone 2 this week",
    });
    const steps = commitmentDetail(item({ idea: "steps", goal: 5, threshold: 8000, weeks: null }), f, asOf, "off");
    expect(steps).toMatchObject({
      title: "8k steps on 5 days", figure: { big: "1 of 5", small: "days this week" }, days: null,
      bars: { values: [9100, 6200, null, null, null, null, null], line: 8000, lineText: "8k", today: 3 },
      easier: "7k steps on 5 days",
    });
    const glasses = commitmentDetail(item({ idea: "glasses", goal: 4, threshold: null, weeks: null }, "2033-06-13", [asOf]), f, asOf, "unasked");
    expect(glasses).toMatchObject({
      tap: true, doneToday: true, figure: { big: "1 of 4", small: "nights this week" },
      easier: "Red light glasses on 3 nights", share: "Red light glasses on 1 of 4 nights this week",
    });
    const runs = commitmentDetail(item({ idea: "runs", goal: 2, threshold: null, weeks: 3 }), { ...f, runs: ["2033-06-14"] }, asOf, "on");
    expect(runs).toMatchObject({ easier: "1 run a week", share: "1 of 2 runs this week" });
  });
});

describe("weekly texts", () => {
  const zone2 = item({ idea: "zone2", goal: 45, threshold: null, weeks: 3 });
  const glasses = item({ idea: "glasses", goal: 4, threshold: null, weeks: null });

  it("lists the week's goals on Monday, with last week where the watch counted it", () => {
    const f = { ...facts((f) => { set(f.zone2, "2033-06-15", 30); }), asOf: "2033-06-19" };
    expect(reminderText([zone2, glasses], f, "2033-06-20")).toBe(
      "New week: 45 min of zone 2 (30 last week) and red light glasses on 4 nights.",
    );
  });

  it("names only what's behind on Thursday, and stays quiet when nothing is", () => {
    const f = facts((f) => { set(f.zone2, "2033-06-14", 25); });
    const behind = item({ idea: "glasses", goal: 4, threshold: null, weeks: null }, "2033-06-13", ["2033-06-14"]);
    expect(reminderText([zone2, behind], f, asOf)).toBe("Halfway through the week: red light glasses on 1 of 4 nights so far.");
    const onTrack = item({ idea: "glasses", goal: 4, threshold: null, weeks: null }, "2033-06-13", ["2033-06-13", "2033-06-14"]);
    expect(reminderText([zone2, onTrack], f, asOf)).toBeNull();
  });

  it("leaves out watch numbers that weren't rebuilt lately", () => {
    const stale = { ...facts(), asOf: "2033-06-10" };
    expect(reminderText([zone2], stale, asOf)).toBeNull();
  });

  it("comes Monday or Thursday at nine in the member's own time", () => {
    // Thursday 10:00 in New York: next is Monday 9:00 EDT.
    expect(nextReminder(new Date("2033-06-16T14:00:00Z"), "America/New_York").toISOString()).toBe("2033-06-20T13:00:00.000Z");
    // Monday 8:00 in New York: later that morning.
    expect(nextReminder(new Date("2033-06-20T12:00:00Z"), "America/New_York").toISOString()).toBe("2033-06-20T13:00:00.000Z");
    expect(nextReminder(new Date("2033-06-20T13:00:00Z"), "America/New_York").toISOString()).toBe("2033-06-23T13:00:00.000Z");
  });
});
