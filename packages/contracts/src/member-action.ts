import * as z from "./zod-runtime.ts";
import { companionMealIdSchema } from "./companion-meals.ts";
import { memoryDisplayNameSchema, memoryDemographicsPatchSchema } from "./memory.ts";
import {
  workoutSessionPresentationV1Schema,
  workoutSessionCardV1Bounds,
  parseWorkoutSessionAppCardEnvelopeV4,
  type WorkoutSessionAppCardEnvelopeV6,
} from "./workout-session-card.ts";
import {
  workoutMemberActionExpectedSetResultV1Schema,
  type WorkoutMemberActionExpectedSetResultV1,
} from "./workout-member-action-result.ts";

export {
  workoutMemberActionExpectedSetResultV1Schema,
  type WorkoutMemberActionExpectedSetResultV1,
} from "./workout-member-action-result.ts";

export const memberActionV1Bounds = {
  actionId: 36,
  exerciseName: 60,
  exercises: workoutSessionCardV1Bounds.exercises,
  expectedFreeformResult: 400,
  freeformResult: 200,
  mutations: 2 * workoutSessionCardV1Bounds.exercises
    * workoutSessionCardV1Bounds.setsPerExercise,
  setsPerExercise: workoutSessionCardV1Bounds.setsPerExercise,
} as const;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const SINGLE_LINE_PATTERN = /^[^\u0000-\u001F\u007F\u2028\u2029\r\n]+$/u;
const WORKOUT_APP_CARD_URL_PATTERN =
  /^https:\/\/www\.withmurph\.ai\/#murph-card=[A-Za-z0-9_-]+$/u;

function singleLineText(maxLength: number) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => value === value.trim(), {
      message: "Expected text without surrounding whitespace.",
    })
    .regex(SINGLE_LINE_PATTERN, "Expected one printable line of text.");
}

const workoutExercisePositionSchema = z
  .number()
  .int()
  .min(1)
  .max(memberActionV1Bounds.exercises);

const workoutSetPositionSchema = z
  .number()
  .int()
  .min(1)
  .max(memberActionV1Bounds.setsPerExercise);

export const workoutMemberActionSetResultV1Schema = z.discriminatedUnion(
  "kind",
  [
    z
      .object({
        kind: z.literal("note"),
        note: singleLineText(memberActionV1Bounds.freeformResult),
      })
      .strict(),
    z
      .object({
        kind: z.literal("reps"),
        reps: z.number().int().min(1).max(999),
      })
      .strict(),
    z
      .object({
        kind: z.literal("weight_reps"),
        reps: z.number().int().min(1).max(999),
        weight: z.number().finite().positive().max(9_999),
        weightUnit: z.enum(["lb", "kg"]),
      })
      .strict(),
  ],
);

export type WorkoutMemberActionSetResultV1 = z.infer<
  typeof workoutMemberActionSetResultV1Schema
>;

export const workoutMemberActionExpectedSetStateV1Schema = z
  .object({
    logged: z.boolean(),
    result: workoutMemberActionExpectedSetResultV1Schema.nullable(),
  })
  .strict()
  .superRefine((state, context) => {
    if (state.logged !== (state.result !== null)) {
      context.addIssue({
        code: "custom",
        message: "Logged state and typed set state must agree.",
        path: ["result"],
      });
    }
  });

export type WorkoutMemberActionExpectedSetStateV1 = z.infer<
  typeof workoutMemberActionExpectedSetStateV1Schema
>;

const workoutMemberActionExpectedSetV1Schema = z
  .object({
    logged: z.boolean(),
  })
  .strict();

const workoutMemberActionExpectedExerciseV1Schema = z
  .object({
    name: singleLineText(memberActionV1Bounds.exerciseName),
    sets: z
      .array(workoutMemberActionExpectedSetV1Schema)
      .min(1)
      .max(memberActionV1Bounds.setsPerExercise),
  })
  .strict();

export const workoutMemberActionMutationV1Schema = z.discriminatedUnion(
  "kind",
  [
    z
      .object({
        exercisePosition: workoutExercisePositionSchema,
        kind: z.literal("exercise.append"),
        mode: z.enum(["bodyweight", "weight_reps"]).nullable(),
        name: singleLineText(memberActionV1Bounds.exerciseName),
        setCount: z
          .number()
          .int()
          .min(1)
          .max(memberActionV1Bounds.setsPerExercise),
        unitOverride: z.enum(["lb", "kg"]).nullable(),
      })
      .strict(),
    z
      .object({
        exercisePosition: workoutExercisePositionSchema,
        kind: z.literal("exercise.rename"),
        name: singleLineText(memberActionV1Bounds.exerciseName),
      })
      .strict(),
    z
      .object({
        exerciseName: singleLineText(memberActionV1Bounds.exerciseName),
        exercisePosition: workoutExercisePositionSchema,
        expectedResult: workoutMemberActionExpectedSetResultV1Schema.nullable(),
        kind: z.literal("set.put"),
        result: workoutMemberActionSetResultV1Schema,
        setPosition: workoutSetPositionSchema,
      })
      .strict(),
    z
      .object({
        exerciseName: singleLineText(memberActionV1Bounds.exerciseName),
        exercisePosition: workoutExercisePositionSchema,
        kind: z.literal("set.append"),
        result: workoutMemberActionSetResultV1Schema.nullable(),
        setPosition: workoutSetPositionSchema,
      })
      .strict(),
    z
      .object({
        exerciseName: singleLineText(memberActionV1Bounds.exerciseName),
        exercisePosition: workoutExercisePositionSchema,
        expectedSets: z
          .array(workoutMemberActionExpectedSetStateV1Schema)
          .min(2)
          .max(memberActionV1Bounds.setsPerExercise),
        kind: z.literal("set.remove"),
        setPosition: workoutSetPositionSchema,
      })
      .strict(),
  ],
).superRefine((mutation, context) => {
  if (
    mutation.kind === "set.put"
    && mutation.expectedResult !== null
    && mutation.expectedResult.kind !== mutation.result.kind
  ) {
    context.addIssue({
      code: "custom",
      message: "A set update must compare and write the same field family.",
      path: ["expectedResult"],
    });
  }
  if (mutation.kind === "set.remove") {
    if (mutation.setPosition > mutation.expectedSets.length) {
      context.addIssue({
        code: "custom",
        message: "A removed set must exist in the expected exercise snapshot.",
        path: ["setPosition"],
      });
    }
  }
});

export type WorkoutMemberActionMutationV1 = z.infer<
  typeof workoutMemberActionMutationV1Schema
>;

type WorkoutMemberActionSetPutV1 = Extract<
  WorkoutMemberActionMutationV1,
  { kind: "set.put" }
>;
type WorkoutMemberActionSetAppendV1 = Extract<
  WorkoutMemberActionMutationV1,
  { kind: "set.append" }
>;
type WorkoutMemberActionSetRemoveV1 = Extract<
  WorkoutMemberActionMutationV1,
  { kind: "set.remove" }
>;

function destructiveSetBatchChangesVisibleSequence(input: {
  exercisePosition: number;
  expectedSets: WorkoutMemberActionExpectedSetStateV1[];
  mutations: WorkoutMemberActionMutationV1[];
}): boolean {
  const projected = input.expectedSets.map((state) => ({
    logged: state.logged,
    result: state.result === null ? null : { ...state.result },
  }));
  const puts = input.mutations.filter(
    (mutation): mutation is WorkoutMemberActionSetPutV1 =>
      mutation.kind === "set.put"
      && mutation.exercisePosition === input.exercisePosition,
  );
  for (const mutation of puts) {
    if (projected[mutation.setPosition - 1] === undefined) {
      return true;
    }
    projected[mutation.setPosition - 1] = {
      logged: true,
      result: mutation.result,
    };
  }

  const removals = input.mutations.filter(
    (mutation): mutation is WorkoutMemberActionSetRemoveV1 =>
      mutation.kind === "set.remove"
      && mutation.exercisePosition === input.exercisePosition,
  ).sort((left, right) => right.setPosition - left.setPosition);
  for (const mutation of removals) {
    projected.splice(mutation.setPosition - 1, 1);
  }

  const appends = input.mutations.filter(
    (mutation): mutation is WorkoutMemberActionSetAppendV1 =>
      mutation.kind === "set.append"
      && mutation.exercisePosition === input.exercisePosition,
  ).sort((left, right) => left.setPosition - right.setPosition);
  for (const mutation of appends) {
    if (mutation.setPosition !== projected.length + 1) {
      return true;
    }
    projected.push({
      logged: mutation.result !== null,
      result: mutation.result,
    });
  }

  return JSON.stringify(projected) !== JSON.stringify(input.expectedSets);
}

export const workoutLiveApplyMemberActionV1Schema = z
  .object({
    expectedWorkout: z
      .object({
        actionBinding: z.string().regex(/^[0-9a-f]{64}$/u),
        exercises: z
          .array(workoutMemberActionExpectedExerciseV1Schema)
          .min(1)
          .max(memberActionV1Bounds.exercises),
        setRemovalBinding: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
      })
      .strict(),
    kind: z.literal("workout.live.apply"),
    mutations: z
      .array(workoutMemberActionMutationV1Schema)
      .min(0)
      .max(memberActionV1Bounds.mutations),
    presentation: workoutSessionPresentationV1Schema.optional(),
    weightUnitPreference: z.enum(["lb", "kg"]).optional(),
    version: z.literal(1),
  })
  .strict()
  .superRefine((action, context) => {
    if (
      action.mutations.length === 0
      && action.weightUnitPreference === undefined
    ) {
      context.addIssue({
        code: "custom",
        message: "A workout action requires a mutation or unit preference.",
        path: ["mutations"],
      });
    }
    const targets = new Map<string, WorkoutMemberActionMutationV1>();
    const removalSnapshots = new Map<
      number,
      { exerciseName: string; expectedSets: string }
    >();
    action.mutations.forEach((mutation, index) => {
      const target = mutation.kind === "exercise.append"
          || mutation.kind === "exercise.rename"
        ? `exercise:${mutation.exercisePosition}`
        : mutation.kind === "set.append"
          ? `set-append:${mutation.exercisePosition}:${mutation.setPosition}`
        : `set:${mutation.exercisePosition}:${mutation.setPosition}`;
      const existing = targets.get(target);
      if (existing) {
        context.addIssue({
          code: "custom",
          message: "Each workout mutation target must be unique.",
          path: ["mutations", index],
        });
        return;
      }
      targets.set(target, mutation);

      if (mutation.kind === "exercise.rename") {
        const expectedExercise = action.expectedWorkout.exercises[
          mutation.exercisePosition - 1
        ];
        if (expectedExercise === undefined) {
          context.addIssue({
            code: "custom",
            message: "An exercise rename must target an expected exercise.",
            path: ["mutations", index],
          });
        } else if (expectedExercise.name === mutation.name) {
          context.addIssue({
            code: "custom",
            message: "An exercise rename must change the visible name.",
            path: ["mutations", index, "name"],
          });
        }
      }

      if (mutation.kind === "set.remove") {
        const snapshot = {
          exerciseName: mutation.exerciseName,
          expectedSets: JSON.stringify(mutation.expectedSets),
        };
        const existingSnapshot = removalSnapshots.get(
          mutation.exercisePosition,
        );
        if (
          existingSnapshot
          && (existingSnapshot.exerciseName !== snapshot.exerciseName
            || existingSnapshot.expectedSets !== snapshot.expectedSets)
        ) {
          context.addIssue({
            code: "custom",
            message: "Set removals for one exercise must share one snapshot.",
            path: ["mutations", index, "expectedSets"],
          });
          return;
        }
        removalSnapshots.set(mutation.exercisePosition, snapshot);
      }
    });

    const removals = action.mutations.filter(
      (mutation) => mutation.kind === "set.remove",
    );
    if (removals.length > 0 && action.expectedWorkout.setRemovalBinding === undefined) {
      context.addIssue({
        code: "custom",
        message: "Set removal requires an exact canonical-state binding.",
        path: ["expectedWorkout", "setRemovalBinding"],
      });
    }

    const checkedRemovalExercises = new Set<number>();
    removals.forEach((removal) => {
      if (checkedRemovalExercises.has(removal.exercisePosition)) {
        return;
      }
      checkedRemovalExercises.add(removal.exercisePosition);
      if (!destructiveSetBatchChangesVisibleSequence({
        exercisePosition: removal.exercisePosition,
        expectedSets: removal.expectedSets,
        mutations: action.mutations,
      })) {
        const index = action.mutations.indexOf(removal);
        context.addIssue({
          code: "custom",
          message: "A destructive set batch must change the visible set sequence.",
          path: ["mutations", index],
        });
      }
    });

    const appendsByExercise = new Map<
      number,
      Array<{
        exerciseName: string;
        index: number;
        setPosition: number;
      }>
    >();
    action.mutations.forEach((mutation, index) => {
      if (mutation.kind !== "set.append") {
        return;
      }
      const appends = appendsByExercise.get(mutation.exercisePosition) ?? [];
      appends.push({
        exerciseName: mutation.exerciseName,
        index,
        setPosition: mutation.setPosition,
      });
      appendsByExercise.set(mutation.exercisePosition, appends);
    });
    for (const [exercisePosition, appends] of appendsByExercise) {
      const expectedExercise = action.expectedWorkout.exercises[
        exercisePosition - 1
      ];
      if (expectedExercise === undefined) {
        context.addIssue({
          code: "custom",
          message: "A set append must target an existing expected exercise.",
          path: ["mutations", appends[0]!.index],
        });
        continue;
      }
      const removedPositions = new Set(
        removals.flatMap((removal) =>
          removal.exercisePosition === exercisePosition
            ? [removal.setPosition]
            : []
        ),
      );
      const firstAppendPosition = expectedExercise.sets.length
        - removedPositions.size
        + 1;
      const orderedAppends = appends.slice().sort((left, right) =>
        left.setPosition - right.setPosition
      );
      orderedAppends.forEach((append, appendIndex) => {
        if (
          append.exerciseName !== expectedExercise.name
          || append.setPosition !== firstAppendPosition + appendIndex
        ) {
          context.addIssue({
            code: "custom",
            message: "New sets must append contiguously after retained sets.",
            path: ["mutations", append.index],
          });
        }
      });
    }
  });

export type WorkoutLiveApplyMemberActionV1 = z.infer<
  typeof workoutLiveApplyMemberActionV1Schema
>;

export const workoutLiveSnapshotMemberActionV1Schema = z
  .object({
    kind: z.literal("workout.live.snapshot"),
    presentation: workoutSessionPresentationV1Schema,
    version: z.literal(1),
    workoutBinding: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();

export type WorkoutLiveSnapshotMemberActionV1 = z.infer<
  typeof workoutLiveSnapshotMemberActionV1Schema
>;

// Read-only compatibility for encrypted mailbox outcomes and checkpoint receipts
// produced before retirement. Remove only after retained snapshots and rows drain.
const legacyMealNamesRepairResultSchema = z.object({
  kind: z.literal("meal.names.repair"), version: z.literal(1),
  batch: z.number().int().min(0), done: z.boolean(),
  scanned: z.number().int().min(0), renamed: z.number().int().min(0), skipped: z.number().int().min(0),
  invalid: z.number().int().min(0), changed: z.number().int().min(0),
}).strict();

export const demographicsSetMemberActionV1Schema = z.object({
  kind: z.literal("demographics.set"),
  version: z.literal(1),
  patch: memoryDemographicsPatchSchema,
}).strict();

export const displayNameSetMemberActionV1Schema = z.object({
  kind: z.literal("display-name.set"),
  version: z.literal(1),
  displayName: memoryDisplayNameSchema,
}).strict();

const measurementRanges = {
  "estimated-vo2-max": { min: 10, max: 90 },
  "body-height": { min: 50, max: 272 },
  "body-weight": { min: 20, max: 350 },
} as const;

const measurementFieldsSchema = z.object({
  metric: z.enum(["estimated-vo2-max", "body-height", "body-weight"]),
  value: z.number().finite(),
}).strict().refine(({ metric, value }) => {
  const range = measurementRanges[metric];
  return value >= range.min && value <= range.max;
}, { message: "Supply a value within the metric's range.", path: ["value"] });

export const measurementAddMemberActionV1Schema = measurementFieldsSchema.safeExtend({
  kind: z.literal("measurement.add"),
  version: z.literal(1),
});

/** Inclusive capture bounds for the version-one at-home station protocols. */
export const combineStationBounds = {
  grip_strength: [0, 150], broad_jump: [1, 400], single_leg_10s: [0, 10],
  tandem_10s: [0, 10], sppb_balance: [0, 4], sitting_rising: [0, 10],
  pushups_max: [0, 200], pushups_knees: [0, 200], pushups_wall: [0, 200],
  pullups_max: [0, 100], plank_hold: [0, 600], side_plank_hold: [0, 600], wall_sit: [0, 600],
  chair_stand_30s: [0, 60], squats_max: [0, 250],
  step_3min: [35, 220], march_2min: [0, 260], seated_reach: [0, 100],
} as const;
export type CombineStation = keyof typeof combineStationBounds;
const stationKey = z.custom<CombineStation>(value => typeof value === "string" && Object.hasOwn(combineStationBounds, value));
const integerStations = new Set<CombineStation>(["pushups_max", "pushups_knees", "pushups_wall", "pullups_max",
  "plank_hold", "side_plank_hold", "wall_sit", "chair_stand_30s", "squats_max", "step_3min", "march_2min", "sppb_balance"]);
export const combineStationSchema = z.object({
  key: stationKey, value: z.number().finite().optional(), skipped: z.boolean().optional(),
  variant: z.enum(["toes", "knees", "wall"]).optional(),
}).strict().refine(row => {
  if (row.variant && row.key !== "pushups_max") return false;
  if (row.skipped && row.value === undefined) return true;
  const [min, max] = combineStationBounds[row.key];
  return row.value !== undefined && row.value >= min && row.value <= max
    && (!integerStations.has(row.key) || Number.isInteger(row.value))
    && (row.key !== "sitting_rising" || Number.isInteger(row.value * 2));
}, "Invalid station result.");
export function combineProtocolKey(row: z.infer<typeof combineStationSchema>): CombineStation {
  if (row.variant === "knees") return "pushups_knees";
  if (row.variant === "wall") return "pushups_wall";
  return row.key;
}
export const combineTestsSchema = z.array(combineStationSchema).min(1).max(Object.keys(combineStationBounds).length)
  .refine(rows => rows.some(row => !row.skipped && row.value !== undefined), "Record at least one station.")
  .refine(rows => new Set(rows.map(combineProtocolKey)).size === rows.length, "Duplicate station.");

export const foodWeekLimits = {
  vegetables: 140, fruit: 140, whole_grains: 140, plants: 140, red_meat: 140,
  processed_meat: 140, sweet_drinks: 140, sweets: 140, eating_days: 7,
  seafood: 21, plant_oil: 100, fried_days: 7, packaged_days: 7, alcohol: 100, max_occasion: 30,
} as const;
export type FoodWeekKey = keyof typeof foodWeekLimits;
export const foodWeekDependencies: Partial<Record<FoodWeekKey, { maxFrom: FoodWeekKey; message: string }>> = {
  fried_days: { maxFrom: "eating_days", message: "Days with fried foods cannot exceed the number of days you ate." },
  packaged_days: { maxFrom: "eating_days", message: "Days with salty snacks cannot exceed the number of days you ate." },
  max_occasion: { maxFrom: "alcohol", message: "Drinks in one sitting cannot exceed your total drinks for the week." },
};
const foodAnswer = z.object({
  key: z.custom<FoodWeekKey>(v => typeof v === "string" && Object.hasOwn(foodWeekLimits, v)),
  value: z.number().finite().nonnegative(),
}).strict().refine(({ key, value }) => value <= foodWeekLimits[key] && (!key.endsWith("_days") || Number.isInteger(value)));
export const foodWeekAnswersSchema = z.array(foodAnswer).min(1).max(15).refine(rows => {
  const values = new Map(rows.map(row => [row.key, row.value]));

  return ["vegetables", "fruit", "whole_grains", "plants", "red_meat", "processed_meat", "sweet_drinks", "sweets", "eating_days"]
    .every(key => rows.some(row => row.key === key)) && values.size === rows.length;
}).superRefine((rows, ctx) => {
  const values = new Map(rows.map(row => [row.key, row.value]));
  for (const { key, value } of rows) {
    const limit = foodWeekDependencies[key];
    if (limit && value > (values.get(limit.maxFrom) ?? foodWeekLimits[limit.maxFrom])) {
      ctx.addIssue({ code: "custom", message: limit.message });
    }
  }
});
export const healthYouQuestionSchema = z.object({
  key: z.string(),
  text: z.string(),
  hint: z.string().optional(),
  inputKind: z.enum(["options", "date", "number"]).optional(),
  precision: z.literal("month").optional(),
  unit: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  options: z.array(z.object({ value: z.string(), label: z.string() })),
});

// BEGIN generated version-one habit questions
export const habitQuestionsV1 = {
  "racquet_sport": {
    "question": "In the past four weeks, did you play tennis, badminton, squash, pickleball or padel?",
    "options": {
      "Yes": "yes",
      "No": "no"
    },
    "attests": {},
    "legacy": {
      "I'm not sure": null
    }
  },
  "swim_participation": {
    "question": "In the past four weeks, did you swim for exercise?",
    "options": {
      "Yes": "yes",
      "No": "no"
    },
    "attests": {},
    "legacy": {
      "I'm not sure": null
    }
  },
  "aerobics_participation": {
    "question": "In the past four weeks, did you do aerobics or a keep-fit class?",
    "options": {
      "Yes": "yes",
      "No": "no",
      "Only yoga or pilates": null
    },
    "attests": {},
    "legacy": {
      "I'm not sure": null
    }
  },
  "passive_smoke": {
    "question": "How often does someone smoke inside your home?",
    "options": {
      "Never": "never_tobacco",
      "Some days": "some_days",
      "Every day": "daily"
    },
    "attests": {},
    "legacy_attests": {
      "lifetime_other_tobacco": false
    },
    "legacy": {
      "Never used tobacco, smoke indoors every day": "daily",
      "Never used tobacco, no smoke indoors": "never_tobacco",
      "Never used tobacco, smoke indoors some days": null,
      "I use or have used tobacco": null,
      "I'm not sure": null
    },
    "legacy_interpretation": {
      "Never used tobacco, smoke indoors some days": "some_days"
    }
  },
  "tv_hours": {
    "question": "How many hours of TV do you watch most days?",
    "options": {
      "0": "0",
      "1": "1",
      "2": "2",
      "3": "3",
      "4": "4",
      "5": "5",
      "6": "6",
      "7": "7",
      "8": "8",
      "9": "9",
      "10+": "10"
    },
    "attests": {},
    "legacy": {
      "0 hours": "0",
      "1 hours": "1",
      "2 hours": "2",
      "3 hours": "3",
      "4 hours": "4",
      "5 hours": "5",
      "6 hours or more": "6",
      "I'm not sure": null
    }
  },
  "fruit_juice": {
    "question": "How much pure fruit juice do you drink?",
    "options": {
      "None": "none",
      "One small glass a week": "six_week",
      "Some, not every day": null,
      "One small glass a day": "six",
      "One large glass a day or more": "twelve"
    },
    "attests": {},
    "hint": "A small glass holds 6 fl oz. A large glass holds 12 fl oz.",
    "legacy": {
      "About half a large glass (6 fl oz)": "six",
      "One large glass (12 fl oz) or more": "twelve",
      "Another amount": null,
      "I'm not sure": null
    }
  },
  "nonrestorative_sleep": {
    "question": "How often do you wake up feeling that your sleep did not refresh you?",
    "options": {
      "Rarely or never": "rare",
      "Some mornings": "some",
      "Most of the time": "most"
    },
    "attests": {},
    "legacy": {
      "Sometimes": null,
      "I'm not sure": null
    },
    "legacy_interpretation": {
      "Sometimes": "some"
    }
  },
  "daytime_sleepiness": {
    "question": "How often do you doze off during the day without meaning to?",
    "options": {
      "Rarely or never": "rare",
      "Sometimes": null,
      "Often or almost always": "often"
    },
    "attests": {},
    "legacy": {
      "I'm not sure": null
    }
  },
  "habitual_nap": {
    "question": "How long do you usually nap during the day?",
    "options": {
      "No, or rarely": "none",
      "Under 1 hour": "short_epic",
      "1 hour or more": "hour_epic"
    },
    "attests": {},
    "legacy": {
      "I do not nap": "none",
      "Less than 90 minutes": null,
      "90 minutes or longer": "long",
      "I'm not sure": null
    }
  },
  "visits_household": {
    "question": "Who lives with you, and how often do friends or family visit in person?",
    "options": {},
    "attests": {},
    "legacy": {
      "I live alone and have daily visits": "daily_alone",
      "I live with others and have daily visits": "daily_shared",
      "I live alone and never have visits": "never_alone",
      "I live with others and never have visits": "never_shared",
      "Something else": null,
      "I'm not sure": null
    }
  },
  "usual_pace": {
    "question": "When you go for your regular walks, how fast do you usually walk?",
    "options": {
      "Slowly": "slow",
      "At an average pace": "average",
      "Briskly or fast": "brisk_or_fast",
      "I do not walk regularly": null
    },
    "attests": {
      "walks_regularly": true
    },
    "legacy": {
      "I'm not sure": null
    }
  },
  "cycle_commute": {
    "question": "How do you usually get to work?",
    "options": {
      "Bike": "cycle_only",
      "Car or public transport": "car_or_public_transport",
      "Walk": "walk",
      "A mix": null,
      "Work from home": null,
      "Not working": null
    },
    "attests": {
      "commutes_to_work": true
    },
    "legacy": {
      "By bicycle only": "cycle_only",
      "By car or public transport": "car_or_public_transport",
      "Another way, a mix, or no commute": null,
      "I'm not sure": null
    }
  },
  "daily_cigar": {
    "question": "Which description fits your lifetime tobacco use?",
    "options": {},
    "attests": {
      "lifetime_other_tobacco": false
    },
    "legacy": {
      "I have never used tobacco": "never_tobacco",
      "I use cigars every day and have never used another tobacco product": "current_daily_exclusive_cigar",
      "Something else": null,
      "I'm not sure": null
    }
  },
  "smokeless": {
    "question": "Which description fits your lifetime tobacco use?",
    "options": {},
    "attests": {
      "lifetime_other_tobacco": false
    },
    "legacy": {
      "I have never used tobacco": "never_tobacco",
      "I use chewing tobacco or snuff now and have never used another tobacco product": "current_exclusive_smokeless",
      "Something else": null,
      "I'm not sure": null
    }
  },
  "coffee_cups": {
    "question": "How many cups of coffee do you drink most days?",
    "options": {
      "0": 0,
      "1": 1,
      "2": 2,
      "3": 3,
      "4": 4,
      "5": 5,
      "6": 6,
      "7": 7,
      "8": 8,
      "9": 9,
      "10+": 10
    },
    "attests": {},
    "legacy": {
      "None or rarely": 0,
      "Three": 3,
      "Another amount": null,
      "I'm not sure": null
    }
  },
  "tea_cups": {
    "question": "How many cups of black or green tea do you drink most days?",
    "options": {
      "0": 0,
      "1": 1,
      "2": 2,
      "3": 3,
      "4": 4,
      "5": 5,
      "6": 6,
      "7": 7,
      "8": 8,
      "9": 9,
      "10+": 10
    },
    "attests": {},
    "legacy": {
      "10 to 30": 10,
      "More than 30": null,
      "I'm not sure": null
    }
  },
  "olive_oil": {
    "question": "How much olive oil do you use most days?",
    "options": {
      "None or rarely": "never_or_rare",
      "Less than half a tablespoon": "under_half",
      "Half a tablespoon": "half",
      "More than half a tablespoon": "above_7_g_day"
    },
    "attests": {},
    "hint": "Include oil used in cooking.",
    "legacy": {
      "Another amount": null,
      "I'm not sure": null
    }
  },
  "sleep_initiation": {
    "question": "How often do you have trouble falling asleep at bedtime?",
    "options": {
      "Rarely or never": "infrequent",
      "Sometimes": "infrequent",
      "Most of the time": "most"
    },
    "attests": {},
    "legacy": {
      "I'm not sure": null
    }
  },
  "early_waking": {
    "question": "How often do you wake earlier than you want and have trouble falling asleep again?",
    "options": {
      "Rarely or never": "infrequent",
      "Sometimes": "infrequent",
      "Most of the time": "most"
    },
    "attests": {},
    "legacy": {
      "I'm not sure": null
    }
  },
  "home_stairs": {
    "question": "How many flights of stairs do you climb at home on a usual day?",
    "options": {
      "No flights": "none",
      "No stairs where I live": "none",
      "1 to 5": "one_to_five",
      "6 to 10": "six_to_ten",
      "More than 10": "eleven_to_fifteen"
    },
    "attests": {},
    "hint": "Think of the past four weeks. One flight is 10 steps.",
    "legacy": {
      "None": "none",
      "11 to 15": "eleven_to_fifteen",
      "16 or more": "sixteen_plus",
      "No stairs at home": null,
      "I'm not sure": null
    },
    "legacy_interpretation": {
      "No stairs at home": "none"
    }
  },
  "yogurt_frequency": {
    "question": "Over the past year, how often did you eat one cup of yogurt (about 245 g)?",
    "options": {
      "None": "none",
      "Up to three times a month": "monthly",
      "Once a week": "weekly",
      "Two to four times a week": "two_four",
      "More than four times a week": "above_four"
    },
    "attests": {},
    "legacy": {
      "I'm not sure": null
    }
  },
  "nut_frequency": {
    "question": "Over the past year, how often did you eat a handful of peanuts or tree nuts (about 28 g), excluding nut butter?",
    "options": {
      "Never or almost never": "never",
      "One to three times a month": "monthly",
      "Once a week": "weekly",
      "Two to four times a week": "two_four",
      "Five or six times a week": "five_six",
      "Daily or more": "daily"
    },
    "attests": {},
    "legacy": {
      "I'm not sure": null
    }
  },
  "living_alone": {
    "question": "Do you live alone?",
    "options": {
      "Yes": "yes",
      "No": "no"
    },
    "attests": {},
    "ask_ages": [
      20,
      69
    ],
    "legacy": {
      "Prefer to skip": null
    }
  },
  "loneliness": {
    "question": "Do you often feel lonely?",
    "options": {
      "Yes": "yes",
      "No": "no"
    },
    "attests": {},
    "legacy": {
      "Prefer to skip": null
    }
  },
  "natural_teeth": {
    "question": "How many of your own teeth do you have, excluding implants and dentures?",
    "options": {
      "None": "none",
      "1 to 9": "one_to_nine",
      "10 to 19": "ten_to_nineteen",
      "20 or more": "twenty_plus"
    },
    "attests": {},
    "hint": "A full set is 28 teeth, or 32 with wisdom teeth.",
    "legacy": {
      "Not sure or prefer to skip": null
    }
  },
  "chewing_change": {
    "question": "Are hard foods harder for you to chew than they were six months ago?",
    "options": {
      "Yes": "yes",
      "No": "no"
    },
    "attests": {},
    "legacy": {
      "Not sure or prefer to skip": null
    }
  },
  "widespread_pain": {
    "question": "Where have you had pain for more than three months?",
    "options": {
      "No": "none",
      "In some places": "regional",
      "All over": "widespread"
    },
    "attests": {},
    "hint": "Count pain that got in the way of your usual activities in the past month.",
    "legacy": {
      "Pain all over my body": "widespread",
      "Pain in some places only": null,
      "No pain lasting that long": "none",
      "Not sure or prefer to skip": null
    },
    "legacy_interpretation": {
      "Pain in some places only": "regional"
    }
  },
  "table_salt": {
    "question": "How often do you add salt to food at the table, after cooking?",
    "options": {
      "Never or rarely": "rare",
      "Sometimes": "sometimes",
      "Usually": "usually",
      "Always": "always"
    },
    "attests": {},
    "legacy": {
      "Not sure or prefer to skip": null
    }
  },
  "sitting_inactive": {
    "question": "Which describes your usual sitting time and your activity last week? Count walks for exercise or recreation and any activity that made you breathe harder.",
    "options": {},
    "attests": {},
    "legacy": {
      "Sat less than 4 hours a day and did none of that activity": "low",
      "Sat more than 8 hours a day and did none of that activity": "high",
      "Another combination": null,
      "Not sure or prefer to skip": null
    }
  },
  "volunteer_hours": {
    "question": "Over the past year, how much time did you volunteer in a typical week?",
    "options": {
      "None": "none",
      "Under 1 hour (1 to 49 hours a year)": "low",
      "1 to 2 hours (50 to 99 hours a year)": "medium",
      "2 hours or more (100+ hours a year)": "high"
    },
    "attests": {},
    "hint": "Count unpaid time for a charity, school, health group or faith group. Use your yearly total if you are near a cutoff.",
    "legacy": {
      "1 to 49 hours": null,
      "50 to 99 hours": "medium",
      "100 hours or more": "high",
      "Not sure or prefer to skip": null
    },
    "legacy_interpretation": {
      "1 to 49 hours": "low"
    }
  },
  "fried_chicken": {
    "question": "In the past three months, how often did you eat fried chicken?",
    "options": {
      "Never": "none",
      "Under twice a month": "rare",
      "2 or 3 times a month": "monthly",
      "Once a week or more": "weekly"
    },
    "attests": {},
    "legacy_attests": {
      "postmenopausal": true
    },
    "answer_attests": {
      "I am not past menopause": {
        "postmenopausal": false
      }
    },
    "legacy": {
      "None": "none",
      "Less than two servings a month": "rare",
      "Two or three servings a month": "monthly",
      "At least one serving a week": "weekly",
      "I am not past menopause": null,
      "Not sure or prefer to skip": null
    }
  },
  "fried_seafood": {
    "question": "In the past three months, how often did you eat fried fish or shellfish?",
    "options": {
      "Never": "none",
      "Under twice a month": "rare",
      "2 or 3 times a month": "monthly",
      "Once a week or more": "weekly"
    },
    "attests": {},
    "legacy_attests": {
      "postmenopausal": true
    },
    "answer_attests": {
      "I am not past menopause": {
        "postmenopausal": false
      }
    },
    "legacy": {
      "None": "none",
      "Less than two servings a month": null,
      "Two or three servings a month": null,
      "At least one serving a week": "weekly",
      "I am not past menopause": null,
      "Not sure or prefer to skip": null
    },
    "legacy_interpretation": {
      "Less than two servings a month": "rare",
      "Two or three servings a month": "monthly"
    }
  },
  "cycle_participation": {
    "question": "In the past four weeks, did you ride a bicycle for at least 15 minutes at a time, for any reason?",
    "options": {
      "Yes": "yes",
      "No": "no",
      "Only an indoor bike": null
    },
    "attests": {},
    "legacy": {
      "Not sure or prefer to skip": null
    }
  },
  "weekly_group_activity": {
    "question": "Do you usually take part in a group activity at least once a week, such as a club, class or community gathering?",
    "options": {
      "Yes": "yes",
      "No": "no"
    },
    "attests": {},
    "legacy": {
      "Not sure or prefer to skip": null
    }
  },
  "sitting_hours": {
    "attests": {},
    "question": "How many hours do you sit on a usual day?",
    "options": {
      "Under 4 hours": "low",
      "4 to 8 hours": "middle",
      "More than 8 hours": "high"
    },
    "ages": [
      20,
      80
    ],
    "days": 14,
    "context": true
  },
  "exercise_last_week": {
    "attests": {},
    "question": "Did you exercise last week?",
    "options": {
      "Yes": "yes",
      "No": "no"
    },
    "hint": "Count walks for exercise or fun and any moderate or hard activity.",
    "ages": [
      20,
      80
    ],
    "days": 14,
    "context": true
  },
  "visit_frequency": {
    "attests": {},
    "question": "How often do you see friends or family in person?",
    "options": {
      "Every day": "daily",
      "2 to 4 times a week": "several",
      "Once a week": "weekly",
      "Once a month": "monthly",
      "Once every 3 months": "quarterly",
      "Never": "never"
    },
    "hint": "Count visits you make and visits to you.",
    "ages": [
      20,
      69
    ],
    "days": 90,
    "context": true
  },
  "other_tobacco": {
    "attests": {},
    "question": "Which best fits your lifetime tobacco use?",
    "options": {
      "Never used tobacco": "never_tobacco",
      "Only cigars, every day now": "current_daily_exclusive_cigar",
      "Only chew or snuff, still using it": "current_exclusive_smokeless",
      "Another history": "other"
    },
    "ages": [
      20,
      79
    ],
    "days": 90,
    "context": true
  },
  "menopause": {
    "attests": {},
    "question": "Have your periods stopped for good?",
    "options": {
      "Yes, I am past menopause": "yes",
      "No": "no"
    },
    "hint": "Choose yes if you have gone through menopause, naturally or after surgery.",
    "ages": [
      50,
      79
    ],
    "days": null,
    "context": true,
    "sexes": [
      "female"
    ]
  },
  "lifting_frequency": {
    "question": "How often do you lift weights or do strength training?",
    "options": {
      "Never": "never",
      "Less than once a month": "under monthly",
      "1 to 3 times a month": "1–3/month",
      "Once or twice a week": "1–2/week",
      "3 or more times a week": "3+/week"
    },
    "legacy": {},
    "attests": {},
    "context": true,
    "ages": [
      20,
      79
    ],
    "days": 28
  }
} as const;
// END generated version-one habit questions

const yesNoUnsure = z.enum(["yes", "no", "unsure"]);
export const oneOffAnswerSchema = z.discriminatedUnion("key", [
  z.strictObject({
    key: z.enum(Object.keys(habitQuestionsV1) as (keyof typeof habitQuestionsV1)[]),
    value: z.string().max(160),
  }).refine(answer => {
    const question = habitQuestionsV1[answer.key];
    return Object.hasOwn(question.options, answer.value)
      || ("legacy" in question && Object.hasOwn(question.legacy, answer.value));
  }, {
    message: "Choose one of the options for this question.",
    path: ["value"],
  }),
  z.strictObject({ key: z.literal("ageEligibility"), value: z.enum(["pregnant", "postpartum", "neither"]) }),
  z.strictObject({ key: z.literal("whoopZones"), value: z.enum(["yes", "no", "notSure"]) }),
  z.strictObject({ key: z.literal("smoking"), value: z.enum(["never", "former", "current", "unsure"]) }),
  z.strictObject({ key: z.literal("quitDate"), value: z.union([z.iso.date(), z.string().regex(/^(?!0000)[0-9]{4}$/)]) }),
  z.strictObject({ key: z.literal("alcoholDrinksPerWeek"), value: z.number().finite().min(0).max(150) }),
  z.strictObject({ key: z.literal("diabetes"), value: yesNoUnsure }),
  z.strictObject({ key: z.literal("seriousDisease"), value: yesNoUnsure }),
  z.strictObject({ key: z.literal("selfRatedHealth"), value: z.enum(["excellent", "veryGood", "good", "fair", "poor"]) }),
]);
export const checkInInstrumentSchema = z.discriminatedUnion("instrument", [
  z.object({ instrument: z.literal("combine"), instrumentVersion: z.literal(1), date: z.iso.date(), tests: combineTestsSchema }).strict(),
  z.object({ instrument: z.literal("food-week"), instrumentVersion: z.literal(1), answers: foodWeekAnswersSchema }).strict(),
  z.object({ instrument: z.literal("you-answer"), instrumentVersion: z.literal(1), answer: oneOffAnswerSchema }).strict(),
]);
export type CheckInInstrument = z.infer<typeof checkInInstrumentSchema>;
export const assessmentCheckInSchema = z.object({
  kind: z.literal("assessment.respond"), version: z.literal(1), response: checkInInstrumentSchema,
}).strict();

export const bloodPressureFields = z.object({
  setting: z.enum(["home", "clinic"]).optional(),
  systolic: z.number().int().positive().max(400), diastolic: z.number().int().positive().max(300),
  takenAt: z.isoDateTime({ offset: true }),
}).strict().refine(pair => pair.systolic > pair.diastolic);
export const bloodPressureActionSchema = bloodPressureFields.safeExtend({
  kind: z.literal("measurement.blood-pressure"), version: z.literal(1), date: z.iso.date().optional(),
});

export const projectedCheckInSchema = z.object({
  id: z.string().uuid(), date: z.iso.date(), response: checkInInstrumentSchema,
}).strict();

export const memberActionV1Schema = z.discriminatedUnion("kind", [
  measurementAddMemberActionV1Schema,
  assessmentCheckInSchema,
  bloodPressureActionSchema,
  demographicsSetMemberActionV1Schema,
  displayNameSetMemberActionV1Schema,
  // Decode queued/restored legacy requests only; the runner consumes this as a
  // no-op. Keep until old producers and retained snapshots have drained.
  z.object({ kind: z.literal("meal.names.repair"), version: z.literal(1), batch: z.number().int().min(0).max(100000) }).strict(),
  workoutLiveApplyMemberActionV1Schema,
  workoutLiveSnapshotMemberActionV1Schema,
  z.object({ kind: z.literal("meal.delete"), version: z.literal(1), mealId: companionMealIdSchema }).strict(),
]);

export type MemberActionV1 = z.infer<typeof memberActionV1Schema>;

export const memberActionIdV1Schema = z
  .string()
  .length(memberActionV1Bounds.actionId)
  .regex(UUID_PATTERN, "Expected a UUID action identity.");

export const companionDemographicsRequestSchema = memoryDemographicsPatchSchema.safeExtend({
  actionId: memberActionIdV1Schema,
  requestedAt: z.isoDateTime({ offset: true }),
});

export const companionMeasurementRequestSchema = measurementFieldsSchema.safeExtend({
  actionId: memberActionIdV1Schema,
  requestedAt: z.isoDateTime({ offset: true }),
});

export const memberActionRequestV1Schema = z
  .object({
    action: memberActionV1Schema,
    actionId: memberActionIdV1Schema,
    requestedAt: z.isoDateTime({ offset: true }),
    schemaVersion: z.literal(1),
  })
  .strict();

export type MemberActionRequestV1 = z.infer<
  typeof memberActionRequestV1Schema
>;

export const memberActionRejectionReasonV1Schema = z.enum([
  "demographics_unresolved",
  "check_in_changed",
  "meal_not_found",
  "meal_changed",
  "multiple_active_workouts",
  "no_active_workout",
  "workout_changed",
]);

export type MemberActionRejectionReasonV1 = z.infer<
  typeof memberActionRejectionReasonV1Schema
>;

const workoutLiveCardResultShape = {
  card: z.custom<WorkoutSessionAppCardEnvelopeV6>((value) =>
    value !== null && typeof value === "object" && "schemaVersion" in value
    && value.schemaVersion === 6 && parseWorkoutSessionAppCardEnvelopeV4(value) !== null,
  ).optional(),
  // Read compatibility for already persisted results from the URL-based producer.
  cardUrl: z.string().max(2_047).regex(WORKOUT_APP_CARD_URL_PATTERN).optional(),
};

function hasExactlyOneWorkoutCard(value: { card?: unknown; cardUrl?: string }): boolean {
  return (value.card !== undefined) !== (value.cardUrl !== undefined);
}

export const workoutLiveSnapshotMemberActionResultV1Schema = z
  .object({
    ...workoutLiveCardResultShape,
    kind: z.literal("workout.live.snapshot"),
    version: z.literal(1),
  })
  .strict().refine(hasExactlyOneWorkoutCard, "Expected exactly one authoritative workout card.");

export type WorkoutLiveSnapshotMemberActionResultV1 = z.infer<
  typeof workoutLiveSnapshotMemberActionResultV1Schema
>;

export const workoutLiveApplyMemberActionResultV1Schema = z
  .object({
    ...workoutLiveCardResultShape,
    kind: z.literal("workout.live.apply"),
    version: z.literal(1),
  })
  .strict().refine(hasExactlyOneWorkoutCard, "Expected exactly one authoritative workout card.");

export type WorkoutLiveApplyMemberActionResultV1 = z.infer<
  typeof workoutLiveApplyMemberActionResultV1Schema
>;

export const memberActionResultV1Schema = z.discriminatedUnion("kind", [
  legacyMealNamesRepairResultSchema,
  workoutLiveApplyMemberActionResultV1Schema,
  workoutLiveSnapshotMemberActionResultV1Schema,
]);

export type MemberActionResultV1 = z.infer<typeof memberActionResultV1Schema>;

export const memberActionOutcomeV1Schema = z
  .object({
    actionId: memberActionIdV1Schema,
    completedAt: z.isoDateTime({ offset: true }),
    reason: memberActionRejectionReasonV1Schema.nullable(),
    result: memberActionResultV1Schema.optional(),
    schemaVersion: z.literal(1),
    status: z.enum(["applied", "rejected", "unchanged"]),
  })
  .strict()
  .superRefine((outcome, context) => {
    if ((outcome.status === "rejected") !== (outcome.reason !== null)) {
      context.addIssue({
        code: "custom",
        message: "Only a rejected member action carries a reason.",
        path: ["reason"],
      });
    }
    if (
      outcome.result !== undefined
      && (
        outcome.status === "rejected"
        || (
          outcome.result.kind === "workout.live.snapshot"
          && outcome.status !== "unchanged"
        )
      )
    ) {
      context.addIssue({
        code: "custom",
        message: "The member-action result is not valid for this terminal status.",
        path: ["result"],
      });
    }
  });

export type MemberActionOutcomeV1 = z.infer<typeof memberActionOutcomeV1Schema>;

export const memberActionStatusV1Schema = z.union([
  z.object({
    actionId: memberActionIdV1Schema,
    schemaVersion: z.literal(1),
    status: z.literal("pending"),
  }).strict(),
  memberActionOutcomeV1Schema,
]);

export type MemberActionStatusV1 = z.infer<typeof memberActionStatusV1Schema>;

export function parseMemberActionRequestV1(
  value: unknown,
): MemberActionRequestV1 {
  return memberActionRequestV1Schema.parse(value);
}

export function parseMemberActionOutcomeV1(value: unknown): MemberActionOutcomeV1 {
  return memberActionOutcomeV1Schema.parse(value);
}
