import { createRegistryQueries, goalRegistryDefinition } from "./registries.ts";

export const {
  list: listGoals,
  read: readGoal,
  show: showGoal,
} = createRegistryQueries(goalRegistryDefinition);
