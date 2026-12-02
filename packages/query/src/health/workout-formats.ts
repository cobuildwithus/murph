import { createRegistryQueries, workoutFormatRegistryDefinition } from "./registries.ts";

export const {
  list: listWorkoutFormats,
  read: readWorkoutFormat,
  show: showWorkoutFormat,
} = createRegistryQueries(workoutFormatRegistryDefinition);

export type {
  WorkoutFormatQueryEntity,
  WorkoutFormatQueryRecord,
} from "./registries.ts";
