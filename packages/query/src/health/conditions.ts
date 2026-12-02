import { createRegistryQueries, conditionRegistryDefinition } from "./registries.ts";

export const {
  list: listConditions,
  read: readCondition,
  show: showCondition,
} = createRegistryQueries(conditionRegistryDefinition);
