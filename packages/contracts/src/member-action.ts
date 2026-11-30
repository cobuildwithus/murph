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
  pullups_max: [0, 100], chair_stand_30s: [0, 60], squats_max: [0, 250],
  step_3min: [35, 220], march_2min: [0, 260], seated_reach: [0, 100],
} as const;
export type CombineStation = keyof typeof combineStationBounds;
const stationKey = z.custom<CombineStation>(value => typeof value === "string" && Object.hasOwn(combineStationBounds, value));
const integerStations = new Set<CombineStation>(["pushups_max", "pushups_knees", "pushups_wall", "pullups_max",
  "chair_stand_30s", "squats_max", "step_3min", "march_2min", "sppb_balance"]);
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
export const combineTestsSchema = z.array(combineStationSchema).min(1).max(15)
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
// BEGIN generated version-one habit questions
export const habitQuestionsV1 = {
  "racquet_sport": {
    "question": "In the past four weeks, did you play tennis, badminton or squash?",
    "options": {
      "Yes": "yes",
      "No": "no",
      "I'm not sure": null
    },
    "attests": {}
  },
  "swim_participation": {
    "question": "In the past four weeks, did you swim for exercise?",
    "options": {
      "Yes": "yes",
      "No": "no",
      "I'm not sure": null
    },
    "attests": {}
  },
  "aerobics_participation": {
    "question": "In the past four weeks, did you do aerobics or a keep-fit class?",
    "options": {
      "Yes": "yes",
      "No": "no",
      "I'm not sure": null
    },
    "attests": {}
  },
  "passive_smoke": {
    "question": "Which describes your tobacco history and the smoke inside your home?",
    "options": {
      "Never used tobacco, smoke indoors every day": "daily",
      "Never used tobacco, no smoke indoors": "never_tobacco",
      "Never used tobacco, smoke indoors some days": null,
      "I use or have used tobacco": null,
      "I'm not sure": null
    },
    "attests": {
      "lifetime_other_tobacco": false
    }
  },
  "tv_hours": {
    "question": "How many hours do you spend watching TV on a typical day?",
    "options": {
      "0 hours": "0",
      "1 hours": "1",
      "2 hours": "2",
      "3 hours": "3",
      "4 hours": "4",
      "5 hours": "5",
      "6 hours or more": "6",
      "I'm not sure": null
    },
    "attests": {}
  },
  "fruit_juice": {
    "question": "How much 100% fruit juice do you drink on a usual day?",
    "options": {
      "None": "none",
      "About half a large glass (6 fl oz)": "six",
      "One large glass (12 fl oz) or more": "twelve",
      "Another amount": null,
      "I'm not sure": null
    },
    "attests": {}
  },
  "nonrestorative_sleep": {
    "question": "How often do you wake up feeling that your sleep did not refresh you?",
    "options": {
      "Rarely or never": "rare",
      "Sometimes": null,
      "Most of the time": "most",
      "I'm not sure": null
    },
    "attests": {}
  },
  "daytime_sleepiness": {
    "question": "How often do you doze off during the day without meaning to?",
    "options": {
      "Rarely or never": "rare",
      "Sometimes": null,
      "Often or almost always": "often",
      "I'm not sure": null
    },
    "attests": {}
  },
  "habitual_nap": {
    "question": "How long do you usually nap during the day?",
    "options": {
      "I do not nap": "none",
      "Less than 90 minutes": null,
      "90 minutes or longer": "long",
      "I'm not sure": null
    },
    "attests": {}
  },
  "visits_household": {
    "question": "Who lives with you, and how often do friends or family visit in person?",
    "options": {
      "I live alone and have daily visits": "daily_alone",
      "I live with others and have daily visits": "daily_shared",
      "I live alone and never have visits": "never_alone",
      "I live with others and never have visits": "never_shared",
      "Something else": null,
      "I'm not sure": null
    },
    "attests": {}
  },
  "usual_pace": {
    "question": "When you go for your regular walks, how fast do you usually walk?",
    "options": {
      "Slowly": "slow",
      "At an average pace": "average",
      "Briskly or fast": "brisk_or_fast",
      "I do not walk regularly": null,
      "I'm not sure": null
    },
    "attests": {
      "walks_regularly": true
    }
  },
  "cycle_commute": {
    "question": "How do you usually get to work?",
    "options": {
      "By bicycle only": "cycle_only",
      "By car or public transport": "car_or_public_transport",
      "Another way, a mix, or no commute": null,
      "I'm not sure": null
    },
    "attests": {
      "commutes_to_work": true
    }
  },
  "daily_cigar": {
    "question": "Which description fits your lifetime tobacco use?",
    "options": {
      "I have never used tobacco": "never_tobacco",
      "I use cigars every day and have never used another tobacco product": "current_daily_exclusive_cigar",
      "Something else": null,
      "I'm not sure": null
    },
    "attests": {
      "lifetime_other_tobacco": false
    }
  },
  "smokeless": {
    "question": "Which description fits your lifetime tobacco use?",
    "options": {
      "I have never used tobacco": "never_tobacco",
      "I use chewing tobacco or snuff now and have never used another tobacco product": "current_exclusive_smokeless",
      "Something else": null,
      "I'm not sure": null
    },
    "attests": {
      "lifetime_other_tobacco": false
    }
  },
  "coffee_cups": {
    "question": "How many cups of coffee do you drink on a usual day?",
    "options": {
      "None or rarely": 0,
      "Three": 3,
      "Another amount": null,
      "I'm not sure": null
    },
    "attests": {}
  },
  "tea_cups": {
    "question": "How many cups of black or green tea do you drink on a usual day?",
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
      "10 to 30": 10,
      "More than 30": null,
      "I'm not sure": null
    },
    "attests": {}
  },
  "olive_oil": {
    "question": "How much olive oil do you eat on a usual day, including oil used in cooking?",
    "options": {
      "None or rarely": "never_or_rare",
      "More than half a tablespoon": "above_7_g_day",
      "Another amount": null,
      "I'm not sure": null
    },
    "attests": {}
  },
  "sleep_initiation": {
    "question": "How often do you have trouble falling asleep at bedtime?",
    "options": {
      "Rarely or never": "infrequent",
      "Sometimes": "infrequent",
      "Most of the time": "most",
      "I'm not sure": null
    },
    "attests": {}
  },
  "early_waking": {
    "question": "How often do you wake earlier than you want and have trouble falling asleep again?",
    "options": {
      "Rarely or never": "infrequent",
      "Sometimes": "infrequent",
      "Most of the time": "most",
      "I'm not sure": null
    },
    "attests": {}
  },
  "home_stairs": {
    "question": "Over the past four weeks, how many flights of about ten steps did you climb at home on a usual day?",
    "options": {
      "None": "none",
      "1 to 5": "one_to_five",
      "6 to 10": "six_to_ten",
      "11 to 15": "eleven_to_fifteen",
      "16 or more": "sixteen_plus",
      "No stairs at home": null,
      "I'm not sure": null
    },
    "attests": {}
  },
  "yogurt_frequency": {
    "question": "Over the past year, how often did you eat one cup of yogurt (about 245 g)?",
    "options": {
      "None": "none",
      "Up to three times a month": "monthly",
      "Once a week": "weekly",
      "Two to four times a week": "two_four",
      "More than four times a week": "above_four",
      "I'm not sure": null
    },
    "attests": {}
  },
  "nut_frequency": {
    "question": "Over the past year, how often did you eat a handful of peanuts or tree nuts (about 28 g), excluding nut butter?",
    "options": {
      "Never or almost never": "never",
      "One to three times a month": "monthly",
      "Once a week": "weekly",
      "Two to four times a week": "two_four",
      "Five or six times a week": "five_six",
      "Daily or more": "daily",
      "I'm not sure": null
    },
    "attests": {}
  },
  "living_alone": {
    "question": "Do you live alone?",
    "options": {
      "Yes": "yes",
      "No": "no",
      "Prefer to skip": null
    },
    "attests": {}
  },
  "loneliness": {
    "question": "Do you often feel lonely?",
    "options": {
      "Yes": "yes",
      "No": "no",
      "Prefer to skip": null
    },
    "attests": {}
  },
  "natural_teeth": {
    "question": "How many of your own teeth do you have, excluding implants and dentures?",
    "options": {
      "None": "none",
      "1 to 9": "one_to_nine",
      "10 to 19": "ten_to_nineteen",
      "20 or more": "twenty_plus",
      "Not sure or prefer to skip": null
    },
    "attests": {}
  },
  "chewing_change": {
    "question": "Are hard foods harder for you to chew than they were six months ago?",
    "options": {
      "Yes": "yes",
      "No": "no",
      "Not sure or prefer to skip": null
    },
    "attests": {}
  },
  "widespread_pain": {
    "question": "Think of pain that got in the way of your usual activities this past month. Where did you have pain that had lasted more than three months?",
    "options": {
      "Pain all over my body": "widespread",
      "Pain in some places only": null,
      "No pain lasting that long": "none",
      "Not sure or prefer to skip": null
    },
    "attests": {}
  },
  "table_salt": {
    "question": "How often do you add salt to food at the table, after cooking?",
    "options": {
      "Never or rarely": "rare",
      "Sometimes": "sometimes",
      "Usually": "usually",
      "Always": "always",
      "Not sure or prefer to skip": null
    },
    "attests": {}
  },
  "sitting_inactive": {
    "question": "Which describes your usual sitting time and your activity last week? Count walks for exercise or recreation and any activity that made you breathe harder.",
    "options": {
      "Sat less than 4 hours a day and did none of that activity": "low",
      "Sat more than 8 hours a day and did none of that activity": "high",
      "Another combination": null,
      "Not sure or prefer to skip": null
    },
    "attests": {}
  },
  "volunteer_hours": {
    "question": "Over the past 12 months, how many hours did you volunteer for a charity, school, health group or religious organization?",
    "options": {
      "None": "none",
      "1 to 49 hours": null,
      "50 to 99 hours": "medium",
      "100 hours or more": "high",
      "Not sure or prefer to skip": null
    },
    "attests": {}
  },
  "fried_chicken": {
    "question": "If you are past menopause, how often did you eat fried chicken over the past three months?",
    "options": {
      "None": "none",
      "Less than two servings a month": "rare",
      "Two or three servings a month": "monthly",
      "At least one serving a week": "weekly",
      "I am not past menopause": null,
      "Not sure or prefer to skip": null
    },
    "attests": {
      "postmenopausal": true
    }
  },
  "fried_seafood": {
    "question": "If you are past menopause, how often did you eat fried fish or fried shellfish over the past three months?",
    "options": {
      "None": "none",
      "Less than two servings a month": null,
      "Two or three servings a month": null,
      "At least one serving a week": "weekly",
      "I am not past menopause": null,
      "Not sure or prefer to skip": null
    },
    "attests": {
      "postmenopausal": true
    }
  },
  "cycle_participation": {
    "question": "In the past four weeks, did you ride a bicycle for at least 15 minutes at a time, for any reason?",
    "options": {
      "Yes": "yes",
      "No": "no",
      "Not sure or prefer to skip": null
    },
    "attests": {}
  },
  "weekly_group_activity": {
    "question": "Do you usually take part in a group activity at least once a week, such as a club, class or community gathering?",
    "options": {
      "Yes": "yes",
      "No": "no",
      "Not sure or prefer to skip": null
    },
    "attests": {}
  }
} as const;
// END generated version-one habit questions

// R25 wire labels include visible options and retained answers from retired questions.
// Web still uses habitQuestionsV1 above for its R24 questions and scoring.
export const habitAnswerLabelsV1 = {
  racquet_sport: ["Yes", "No", "I'm not sure"],
  swim_participation: ["Yes", "No", "I'm not sure"],
  aerobics_participation: ["Yes", "No", "Only yoga or pilates", "I'm not sure"],
  passive_smoke: [
    "Never",
    "Some days",
    "Every day",
    "Never used tobacco, smoke indoors every day",
    "Never used tobacco, no smoke indoors",
    "Never used tobacco, smoke indoors some days",
    "I use or have used tobacco",
    "I'm not sure",
  ],
  tv_hours: [
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "9",
    "10+",
    "0 hours",
    "1 hours",
    "2 hours",
    "3 hours",
    "4 hours",
    "5 hours",
    "6 hours or more",
    "I'm not sure",
  ],
  fruit_juice: [
    "None",
    "One small glass a week",
    "Some, not every day",
    "One small glass a day",
    "One large glass a day or more",
    "About half a large glass (6 fl oz)",
    "One large glass (12 fl oz) or more",
    "Another amount",
    "I'm not sure",
  ],
  nonrestorative_sleep: ["Rarely or never", "Some mornings", "Most of the time", "Sometimes", "I'm not sure"],
  daytime_sleepiness: ["Rarely or never", "Sometimes", "Often or almost always", "I'm not sure"],
  habitual_nap: [
    "No, or rarely",
    "Under 1 hour",
    "1 hour or more",
    "I do not nap",
    "Less than 90 minutes",
    "90 minutes or longer",
    "I'm not sure",
  ],
  visits_household: [
    "I live alone and have daily visits",
    "I live with others and have daily visits",
    "I live alone and never have visits",
    "I live with others and never have visits",
    "Something else",
    "I'm not sure",
  ],
  usual_pace: ["Slowly", "At an average pace", "Briskly or fast", "I do not walk regularly", "I'm not sure"],
  cycle_commute: [
    "Bike",
    "Car or public transport",
    "Walk",
    "A mix",
    "Work from home",
    "Not working",
    "By bicycle only",
    "By car or public transport",
    "Another way, a mix, or no commute",
    "I'm not sure",
  ],
  daily_cigar: [
    "I have never used tobacco",
    "I use cigars every day and have never used another tobacco product",
    "Something else",
    "I'm not sure",
  ],
  smokeless: [
    "I have never used tobacco",
    "I use chewing tobacco or snuff now and have never used another tobacco product",
    "Something else",
    "I'm not sure",
  ],
  coffee_cups: [
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "9",
    "10+",
    "None or rarely",
    "Three",
    "Another amount",
    "I'm not sure",
  ],
  tea_cups: [
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "9",
    "10+",
    "10 to 30",
    "More than 30",
    "I'm not sure",
  ],
  olive_oil: [
    "None or rarely",
    "Less than half a tablespoon",
    "Half a tablespoon",
    "More than half a tablespoon",
    "Another amount",
    "I'm not sure",
  ],
  sleep_initiation: ["Rarely or never", "Sometimes", "Most of the time", "I'm not sure"],
  early_waking: ["Rarely or never", "Sometimes", "Most of the time", "I'm not sure"],
  home_stairs: [
    "No flights",
    "No stairs where I live",
    "1 to 5",
    "6 to 10",
    "More than 10",
    "None",
    "11 to 15",
    "16 or more",
    "No stairs at home",
    "I'm not sure",
  ],
  yogurt_frequency: [
    "None",
    "Up to three times a month",
    "Once a week",
    "Two to four times a week",
    "More than four times a week",
    "I'm not sure",
  ],
  nut_frequency: [
    "Never or almost never",
    "One to three times a month",
    "Once a week",
    "Two to four times a week",
    "Five or six times a week",
    "Daily or more",
    "I'm not sure",
  ],
  living_alone: ["Yes", "No", "Prefer to skip"],
  loneliness: ["Yes", "No", "Prefer to skip"],
  natural_teeth: ["None", "1 to 9", "10 to 19", "20 or more", "Not sure or prefer to skip"],
  chewing_change: ["Yes", "No", "Not sure or prefer to skip"],
  widespread_pain: [
    "No",
    "In some places",
    "All over",
    "Pain all over my body",
    "Pain in some places only",
    "No pain lasting that long",
    "Not sure or prefer to skip",
  ],
  table_salt: ["Never or rarely", "Sometimes", "Usually", "Always", "Not sure or prefer to skip"],
  sitting_inactive: [
    "Sat less than 4 hours a day and did none of that activity",
    "Sat more than 8 hours a day and did none of that activity",
    "Another combination",
    "Not sure or prefer to skip",
  ],
  volunteer_hours: [
    "None",
    "Under 1 hour (1 to 49 hours a year)",
    "1 to 2 hours (50 to 99 hours a year)",
    "2 hours or more (100+ hours a year)",
    "1 to 49 hours",
    "50 to 99 hours",
    "100 hours or more",
    "Not sure or prefer to skip",
  ],
  fried_chicken: [
    "Never",
    "Under twice a month",
    "2 or 3 times a month",
    "Once a week or more",
    "None",
    "Less than two servings a month",
    "Two or three servings a month",
    "At least one serving a week",
    "I am not past menopause",
    "Not sure or prefer to skip",
  ],
  fried_seafood: [
    "Never",
    "Under twice a month",
    "2 or 3 times a month",
    "Once a week or more",
    "None",
    "Less than two servings a month",
    "Two or three servings a month",
    "At least one serving a week",
    "I am not past menopause",
    "Not sure or prefer to skip",
  ],
  cycle_participation: ["Yes", "No", "Only an indoor bike", "Not sure or prefer to skip"],
  weekly_group_activity: ["Yes", "No", "Not sure or prefer to skip"],
  sitting_hours: ["Under 4 hours", "4 to 8 hours", "More than 8 hours"],
  exercise_last_week: ["Yes", "No"],
  visit_frequency: [
    "Every day",
    "2 to 4 times a week",
    "Once a week",
    "Once a month",
    "Once every 3 months",
    "Never",
  ],
  other_tobacco: [
    "Never used tobacco",
    "Only cigars, every day now",
    "Only chew or snuff, still using it",
    "Another history",
  ],
  menopause: ["Yes, I am past menopause", "No"],
} as const;

const yesNoUnsure = z.enum(["yes", "no", "unsure"]);
export const oneOffAnswerSchema = z.discriminatedUnion("key", [
  z.strictObject({
    key: z.enum(Object.keys(habitAnswerLabelsV1) as (keyof typeof habitAnswerLabelsV1)[]),
    value: z.string().max(160),
  }).refine(answer => habitAnswerLabelsV1[answer.key].some(label => label === answer.value), {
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
