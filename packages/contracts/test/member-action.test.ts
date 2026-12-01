import { describe, expect, it } from "vitest";

// Frozen copy of the research release's age/r25/model/questions.json.
import r25Questions from "../fixtures/r25/questions.json" with { type: "json" };
import {
  habitQuestionsV1,
  memberActionOutcomeV1Schema,
  memberActionRequestV1Schema,
  oneOffAnswerSchema,
  parseMemberActionRequestV1,
  parseMemberActionOutcomeV1,
  projectedCheckInSchema,
} from "../src/member-action.ts";

function validRequest() {
  return {
    action: {
      expectedWorkout: {
        actionBinding: "a".repeat(64),
        exercises: [{ name: "Leg press", sets: [{ logged: false }] }],
      },
      kind: "workout.live.apply" as const,
      mutations: [
        {
          exerciseName: "Leg press",
          exercisePosition: 1,
          expectedResult: null,
          kind: "set.put" as const,
          result: {
            kind: "weight_reps" as const,
            reps: 8,
            weight: 180,
            weightUnit: "lb" as const,
          },
          setPosition: 1,
        },
      ],
      version: 1 as const,
    },
    actionId: "2f1c1fdc-c7b0-4d90-b902-8e6295959243",
    requestedAt: "2026-08-12T15:00:00.000Z",
    schemaVersion: 1 as const,
  };
}

function validPresentation() {
  return {
    title: "Strength",
    subtitle: null,
    footer: "Log each set.",
    workout: {
      version: 1 as const,
      state: "active" as const,
      exercises: [{
        name: "Leg press",
        sets: [{ status: "pending" as const, target: "8 reps", actual: null }],
      }],
    },
  };
}

describe("one-off assessment answers", () => {
  const labels: Record<string, readonly string[]> = Object.fromEntries(Object.entries(habitQuestionsV1).map(
    ([key, question]) => [key, Object.keys({ ...question.options, ...("legacy" in question ? question.legacy : {}) })]));

  // Accepted ahead of the scorer that reads it, so workers take the answer before Web asks.
  const acceptedAhead = {
    lifting_frequency: {
      options: {
        "Never": "never", "Less than once a month": "under monthly", "1 to 3 times a month": "1–3/month",
        "Once or twice a week": "1–2/week", "3 or more times a week": "3+/week",
      },
    },
  };

  it("accepts exactly the R25 catalog's visible and legacy habit labels, plus answers accepted ahead", () => {
    expect(Object.keys(labels).sort()).toEqual([...Object.keys(r25Questions), ...Object.keys(acceptedAhead)].sort());
    for (const [key, question] of Object.entries({ ...r25Questions, ...acceptedAhead })) {
      const expected = Object.keys({ ...question.options, ...("legacy" in question ? question.legacy : {}) });
      expect([...labels[key]].sort(), key).toEqual(expected.sort());
      for (const value of expected) {
        const checkIn = {
          id: "0240b999-80d5-4135-9258-e6e039bb213c", date: "2024-04-07",
          response: { instrument: "you-answer", instrumentVersion: 1, answer: { key, value } },
        };
        expect(projectedCheckInSchema.parse(checkIn)).toEqual(checkIn);
      }
    }
  });

  it.each([
    { key: "sitting_hours", value: "unlisted" },
    { key: "sitting_hours", value: "Yes" },
    { key: "unlisted", value: "Yes" },
  ])("rejects an unrecognized habit pair ($key, $value)", answer => {
    expect(oneOffAnswerSchema.safeParse(answer).success).toBe(false);
  });

  it.each([
    ["2024-02-29", true], ["2023-02-29", false], ["2017", true], ["9999", true],
    ["0000", false], ["123", false], ["12345", false], ["20xx", false],
  ] as const)("validates quit date or year %s", (value, valid) => {
    expect(oneOffAnswerSchema.safeParse({ key: "quitDate", value }).success).toBe(valid);
  });
});

describe("member action contract", () => {
  it("reads retained repair requests and old-runner receipts during retirement", () => {
    const request = { ...validRequest(), action: { kind: "meal.names.repair", version: 1, batch: 0 } };
    expect(parseMemberActionRequestV1(request)).toEqual(request);
    const outcome = {
      actionId: request.actionId, completedAt: request.requestedAt,
      schemaVersion: 1, status: "applied", reason: null,
      result: { kind: "meal.names.repair", version: 1, batch: 0, done: true,
        scanned: 5, renamed: 3, skipped: 2, invalid: 1, changed: 1 },
    };
    expect(parseMemberActionOutcomeV1(outcome)).toEqual(outcome);
    const drained = { ...outcome, status: "unchanged", result: undefined };
    expect(parseMemberActionOutcomeV1(drained)).toEqual(drained);
  });

  it("admits only the closed meal deletion payload", () => {
    const request = { ...validRequest(), action: { kind: "meal.delete", version: 1, mealId: "meal_fixture" } };
    expect(parseMemberActionRequestV1(request)).toEqual(request);
    for (const action of [
      { ...request.action, memberId: "member_other" },
      { ...request.action, mealId: "../../other" },
      { ...request.action, version: 2 },
    ]) expect(memberActionRequestV1Schema.safeParse({ ...request, action }).success).toBe(false);
  });

  it("parses a closed, versioned workout action", () => {
    const request = validRequest();

    expect(parseMemberActionRequestV1(request)).toEqual(request);
  });

  it("accepts a bounded rename for an existing exercise", () => {
    const request = validRequest();
    const renamed = {
      ...request,
      action: {
        ...request.action,
        mutations: [{
          exercisePosition: 1,
          kind: "exercise.rename" as const,
          name: "Machine leg press",
        }],
      },
    };

    expect(parseMemberActionRequestV1(renamed)).toEqual(renamed);
  });

  it("rejects no-op and out-of-snapshot exercise renames", () => {
    const request = validRequest();
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: [{
          exercisePosition: 1,
          kind: "exercise.rename",
          name: "Leg press",
        }],
      },
    }).success).toBe(false);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: [{
          exercisePosition: 2,
          kind: "exercise.rename",
          name: "Machine leg press",
        }],
      },
    }).success).toBe(false);
  });

  it("accepts one bounded apply presentation and an apply-only success result", () => {
    const request = validRequest();
    const presentedRequest = {
      ...request,
      action: {
        ...request.action,
        presentation: validPresentation(),
      },
    };
    expect(parseMemberActionRequestV1(presentedRequest)).toEqual(
      presentedRequest,
    );

    const result = {
      cardUrl: "https://www.withmurph.ai/#murph-card=abc_123",
      kind: "workout.live.apply" as const,
      version: 1 as const,
    };
    for (const status of ["applied", "unchanged"] as const) {
      const outcome = {
        actionId: request.actionId,
        completedAt: "2026-08-12T15:00:01.000Z",
        reason: null,
        result,
        schemaVersion: 1 as const,
        status,
      };
      expect(memberActionOutcomeV1Schema.parse(outcome)).toEqual(outcome);
    }
    expect(memberActionOutcomeV1Schema.safeParse({
      actionId: request.actionId,
      completedAt: "2026-08-12T15:00:01.000Z",
      reason: "workout_changed",
      result,
      schemaVersion: 1,
      status: "rejected",
    }).success).toBe(false);
    expect(memberActionOutcomeV1Schema.safeParse({
      actionId: request.actionId,
      completedAt: "2026-08-12T15:00:01.000Z",
      reason: null,
      result: { ...result, kind: "workout.live.snapshot" },
      schemaVersion: 1,
      status: "applied",
    }).success).toBe(false);
  });

  it("requires exactly one editable envelope or historical URL in a result", () => {
    const card = { schemaVersion: 6, card: { k: "w", v: 1, t: "Workout", u: null, f: null, s: "c",
      b: "a".repeat(64), d: "b".repeat(64), e: [["Push-up", null, [["s", null, null]]]],
    } };
    const result = { kind: "workout.live.apply", version: 1, card };
    const outcome = { actionId: validRequest().actionId, completedAt: "2026-08-12T15:00:01.000Z",
      schemaVersion: 1, status: "applied", reason: null, result };
    expect(memberActionOutcomeV1Schema.safeParse(outcome).success).toBe(true);
    for (const invalid of [
      { ...result, cardUrl: "https://www.withmurph.ai/#murph-card=abc_123" },
      { kind: result.kind, version: 1 },
      { ...result, card: { ...card, schemaVersion: 4 } },
      { ...result, card: { ...card, card: { ...card.card, b: undefined } } },
    ]) {
      expect(memberActionOutcomeV1Schema.safeParse({ ...outcome, result: invalid }).success).toBe(false);
    }
  });

  it("rejects malformed or unbounded optional apply presentation", () => {
    const request = validRequest();
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        presentation: {
          ...validPresentation(),
          canonicalWorkoutId: "evt_private",
        },
      },
    }).success).toBe(false);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        presentation: {
          ...validPresentation(),
          workout: {
            ...validPresentation().workout,
            exercises: Array.from({ length: 17 }, (_, index) => ({
              name: `Exercise ${index + 1}`,
              sets: [{ status: "pending", target: null, actual: null }],
            })),
          },
        },
      },
    }).success).toBe(false);
  });

  it("accepts pull-up and push-up results as typed reps", () => {
    const request = {
      ...validRequest(),
      action: {
        ...validRequest().action,
        expectedWorkout: {
          actionBinding: "a".repeat(64),
          exercises: [
            { name: "Pull-ups", sets: [{ logged: false }] },
            { name: "Push-ups", sets: [{ logged: false }] },
          ],
        },
        mutations: [
          {
            exerciseName: "Pull-ups",
            exercisePosition: 1,
            expectedResult: null,
            kind: "set.put" as const,
            result: { kind: "reps" as const, reps: 6 },
            setPosition: 1,
          },
          {
            exerciseName: "Push-ups",
            exercisePosition: 2,
            expectedResult: null,
            kind: "set.put" as const,
            result: { kind: "reps" as const, reps: 15 },
            setPosition: 1,
          },
        ],
      },
    };

    expect(parseMemberActionRequestV1(request)).toEqual(request);
  });

  it("rejects unknown fields and invalid action identities", () => {
    expect(memberActionRequestV1Schema.safeParse({
      ...validRequest(),
      token: "not-part-of-the-contract",
    }).success).toBe(false);
    expect(memberActionRequestV1Schema.safeParse({
      ...validRequest(),
      actionId: "retry-1",
    }).success).toBe(false);
  });

  it("accepts one bounded workout snapshot request and canonical card result", () => {
    const snapshotRequest = {
      action: {
        kind: "workout.live.snapshot",
        presentation: {
          title: "Strength",
          subtitle: null,
          footer: "Log each set.",
          workout: {
            version: 1,
            state: "active",
            exercises: [{
              name: "Leg press",
              sets: [{ status: "pending", target: "8 reps", actual: null }],
            }],
          },
        },
        version: 1,
        workoutBinding: "a".repeat(64),
      },
      actionId: "2f1c1fdc-c7b0-4d90-b902-8e6295959243",
      requestedAt: "2026-08-12T15:00:00.000Z",
      schemaVersion: 1,
    };
    expect(memberActionRequestV1Schema.parse(snapshotRequest)).toEqual(
      snapshotRequest,
    );

    const outcome = {
      actionId: snapshotRequest.actionId,
      completedAt: "2026-08-12T15:00:01.000Z",
      reason: null,
      result: {
        cardUrl: "https://www.withmurph.ai/#murph-card=abc_123",
        kind: "workout.live.snapshot",
        version: 1,
      },
      schemaVersion: 1,
      status: "unchanged",
    };
    expect(memberActionOutcomeV1Schema.parse(outcome)).toEqual(outcome);
    expect(memberActionOutcomeV1Schema.safeParse({
      ...outcome,
      result: {
        ...outcome.result,
        cardUrl: "https://example.com/#murph-card=abc_123",
      },
    }).success).toBe(false);
  });

  it("accepts a full 16 by 16 correction with 512 structural mutations", () => {
    const expectedSets = Array.from({ length: 16 }, () => ({ logged: true, result: { kind: "reps", reps: 8 } }));
    const request = validRequest();
    const full = { ...request, action: { ...request.action,
      expectedWorkout: { actionBinding: "a".repeat(64), setRemovalBinding: "b".repeat(64),
        exercises: Array.from({ length: 16 }, (_, i) => ({ name: `Exercise ${i + 1}`, sets: expectedSets.map(() => ({ logged: true })) })) },
      mutations: Array.from({ length: 16 }, (_, i) => {
        const exercisePosition = i + 1;
        const exerciseName = `Exercise ${exercisePosition}`;
        return [
          { kind: "exercise.rename", exercisePosition, name: `Renamed ${exercisePosition}` },
          ...Array.from({ length: 15 }, (_, j) => ({ kind: "set.remove", exercisePosition, exerciseName, setPosition: j + 2, expectedSets })),
          { kind: "set.put", exercisePosition, exerciseName, setPosition: 1, expectedResult: { kind: "reps", reps: 8 }, result: { kind: "reps", reps: 12 } },
          ...Array.from({ length: 15 }, (_, j) => ({ kind: "set.append", exercisePosition, exerciseName, setPosition: j + 2, result: { kind: "reps", reps: 12 } })),
        ];
      }).flat(),
    } };
    expect(full.action.mutations).toHaveLength(512);
    expect(memberActionRequestV1Schema.safeParse(full).success).toBe(true);
    expect(memberActionRequestV1Schema.safeParse({ ...full, action: { ...full.action,
      mutations: [...full.action.mutations, full.action.mutations[0]],
    } }).success).toBe(false);
  });

  it("bounds workout shape and mutations", () => {
    const request = validRequest();
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        expectedWorkout: {
          actionBinding: request.action.expectedWorkout.actionBinding,
          exercises: Array.from({ length: 17 }, (_, index) => ({
            name: `Exercise ${index + 1}`,
            sets: [{ logged: false }],
          })),
        },
      },
    }).success).toBe(false);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: [],
      },
    }).success).toBe(false);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: [
          ...Array.from({ length: 8 }, (_, index) => ({
            exercisePosition: index + 1,
            kind: "exercise.append" as const,
            mode: null,
            name: `Exercise ${index + 1}`,
            setCount: 1,
            unitOverride: null,
          })),
          ...Array.from({ length: 64 }, (_, index) => ({
            ...request.action.mutations[0],
            exercisePosition: Math.floor(index / 8) + 1,
            setPosition: (index % 8) + 1,
          })),
        ],
      },
    }).success).toBe(true);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        expectedWorkout: {
          ...request.action.expectedWorkout,
          exercises: [{ name: "Leg press", sets: [{ logged: true }] }],
        },
        mutations: [{
          ...request.action.mutations[0],
          expectedResult: {
            kind: "note",
            note: "n".repeat(400),
          },
          result: { kind: "note", note: "corrected" },
        }],
      },
    }).success).toBe(true);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        expectedWorkout: {
          ...request.action.expectedWorkout,
          exercises: [{ name: "Leg press", sets: [{ logged: true }] }],
        },
        mutations: [{
          ...request.action.mutations[0],
          expectedResult: {
            kind: "weight_reps",
            reps: 1e100,
            weight: 1e100,
            weightUnit: null,
          },
        }],
      },
    }).success).toBe(true);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: Array.from(
          { length: 73 },
          () => request.action.mutations[0],
        ),
      },
    }).success).toBe(false);
  });

  it("accepts a preference-only workout editor action", () => {
    const request = validRequest();
    const preferenceOnly = {
      ...request,
      action: {
        ...request.action,
        mutations: [],
        weightUnitPreference: "kg" as const,
      },
    };

    expect(parseMemberActionRequestV1(preferenceOnly)).toEqual(preferenceOnly);
    expect(memberActionRequestV1Schema.safeParse({
      ...preferenceOnly,
      action: {
        ...preferenceOnly.action,
        weightUnitPreference: undefined,
      },
    }).success).toBe(false);
  });

  it("requires new sets to append contiguously after retained sets", () => {
    const request = validRequest();
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: [{
          exerciseName: "Leg press",
          exercisePosition: 1,
          kind: "set.append",
          result: null,
          setPosition: 3,
        }],
      },
    }).success).toBe(false);
  });

  it("requires existing-set updates to own one consistent field family", () => {
    const request = validRequest();
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: [{
          ...request.action.mutations[0],
          result: null,
        }],
      },
    }).success).toBe(false);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: [{
          ...request.action.mutations[0],
          expectedResult: { kind: "note", note: "Previous note" },
        }],
      },
    }).success).toBe(false);
  });

  it("represents exact partial prior fields separately from a strict result", () => {
    const request = validRequest();
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        expectedWorkout: {
          ...request.action.expectedWorkout,
          exercises: [{ name: "Leg press", sets: [{ logged: true }] }],
        },
        mutations: [{
          ...request.action.mutations[0],
          expectedResult: {
            kind: "weight_reps",
            reps: 8,
            weight: null,
            weightUnit: null,
          },
        }],
      },
    }).success).toBe(true);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        expectedWorkout: {
          ...request.action.expectedWorkout,
          exercises: [{ name: "Leg press", sets: [{ logged: true }] }],
        },
        mutations: [{
          ...request.action.mutations[0],
          expectedResult: {
            kind: "weight_reps",
            reps: 0,
            weight: 0,
            weightUnit: null,
          },
        }],
      },
    }).success).toBe(true);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: [{
          ...request.action.mutations[0],
          result: {
            kind: "weight_reps",
            reps: 0,
            weight: 0,
            weightUnit: "lb",
          },
        }],
      },
    }).success).toBe(false);
  });

  it("accepts a set removal only with its exact visible state", () => {
    const request = validRequest();
    const expectedWorkout = {
      ...request.action.expectedWorkout,
      exercises: [{
        name: "Leg press",
        sets: [{ logged: false }, { logged: true }],
      }],
      setRemovalBinding: "b".repeat(64),
    };
    const removal = {
      exerciseName: "Leg press",
      exercisePosition: 1,
      expectedSets: [
        { logged: false, result: null },
        { logged: true, result: { kind: "reps" as const, reps: 8 } },
      ],
      kind: "set.remove" as const,
      setPosition: 2,
    };
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: { ...request.action, expectedWorkout, mutations: [removal] },
    }).success).toBe(true);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        expectedWorkout,
        mutations: [
          removal,
          {
            exerciseName: "Leg press",
            exercisePosition: 1,
            kind: "set.append",
            result: request.action.mutations[0].result,
            setPosition: 2,
          },
        ],
      },
    }).success).toBe(true);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        expectedWorkout,
        mutations: [{
          ...removal,
          expectedSets: [{
            logged: true,
            result: { kind: "reps", reps: 8 },
          }],
        }],
      },
    }).success).toBe(false);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        expectedWorkout,
        mutations: [{
          ...removal,
          setPosition: 3,
        }],
      },
    }).success).toBe(false);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        expectedWorkout,
        mutations: [{
          ...removal,
          expectedSets: [
            { logged: true, result: null },
            { logged: true, result: { kind: "reps", reps: 8 } },
          ],
        }],
      },
    }).success).toBe(false);
  });

  it("rejects a destructive batch whose final visible sequence matches its prestate", () => {
    const request = validRequest();
    const expectedSets = [
      { logged: true, result: { kind: "reps" as const, reps: 10 } },
      { logged: true, result: { kind: "reps" as const, reps: 10 } },
      { logged: true, result: { kind: "reps" as const, reps: 10 } },
    ];
    const expectedWorkout = {
      ...request.action.expectedWorkout,
      exercises: [{
        name: "Leg press",
        sets: expectedSets.map(({ logged }) => ({ logged })),
      }],
      setRemovalBinding: "b".repeat(64),
    };
    const removal = {
      exerciseName: "Leg press",
      exercisePosition: 1,
      expectedSets,
      kind: "set.remove" as const,
      setPosition: 1,
    };
    const append = {
      exerciseName: "Leg press",
      exercisePosition: 1,
      kind: "set.append" as const,
      result: { kind: "reps" as const, reps: 10 },
      setPosition: 3,
    };

    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        expectedWorkout,
        mutations: [removal, append],
      },
    }).success).toBe(false);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        expectedWorkout,
        mutations: [
          removal,
          {
            ...append,
            result: { kind: "reps" as const, reps: 12 },
          },
        ],
      },
    }).success).toBe(true);
  });

  it("rejects duplicate mutation targets so exact replay has one postcondition", () => {
    const request = validRequest();
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: [
          request.action.mutations[0],
          {
            ...request.action.mutations[0],
            result: { kind: "weight_reps", reps: 6, weight: 200, weightUnit: "lb" },
          },
        ],
      },
    }).success).toBe(false);
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: [
          request.action.mutations[0],
          {
            exerciseName: "Leg press",
            exercisePosition: 1,
            expectedSets: [
              { logged: false, result: null },
              { logged: false, result: null },
            ],
            kind: "set.remove",
            setPosition: 1,
          },
        ],
      },
    }).success).toBe(false);

    const append = {
      exercisePosition: 2,
      kind: "exercise.append" as const,
      mode: null,
      name: "Push-up",
      setCount: 1,
      unitOverride: null,
    };
    expect(memberActionRequestV1Schema.safeParse({
      ...request,
      action: {
        ...request.action,
        mutations: [append, append],
      },
    }).success).toBe(false);
  });
});


it("validates display-name actions with the memory name contract", () => {
  const request = (displayName: unknown) => ({ ...validRequest(), action: { kind: "display-name.set", version: 1, displayName } });
  expect(parseMemberActionRequestV1(request("Avery")).action).toEqual({ kind: "display-name.set", version: 1, displayName: "Avery" });
  for (const name of ["", " ", "A".repeat(121), "A\nB", null]) {
    expect(memberActionRequestV1Schema.safeParse(request(name)).success).toBe(false);
  }
  expect(memberActionRequestV1Schema.safeParse({ ...request("Avery"), action: {
    kind: "display-name.set", version: 1, displayName: "Avery", extra: true,
  } }).success).toBe(false);
});


it.each([
  ["estimated-vo2-max", 10, 42.5, 90],
  ["body-height", 50, 170.2, 272],
  ["body-weight", 20, 81.6, 350],
] as const)("accepts only bounded %s readings in the closed measurement action", (metric, min, middle, max) => {
  const action = { kind: "measurement.add", version: 1, metric, value: middle };
  for (const value of [min, middle, max]) {
    expect(parseMemberActionRequestV1({ ...validRequest(), action: { ...action, value } }).action)
      .toEqual({ ...action, value });
  }
  for (const patch of [{ value: min - 0.1 }, { value: max + 0.1 }, { value: Infinity }, { value: NaN },
    { value: -Infinity }, { value: null }, { value: "170" },
    { metric: "weight" }, { unit: "ml/kg/min" }, { occurredAt: "2026-11-06" }, { version: 2 }]) {
    expect(memberActionRequestV1Schema.safeParse({ ...validRequest(), action: { ...action, ...patch } }).success).toBe(false);
  }
});
