import { createRegistryQueries, habitatRegistryDefinition } from "./registries.ts";

export const {
  list: listHabitatAspects,
  read: readHabitatAspect,
  show: showHabitatAspect,
} = createRegistryQueries(habitatRegistryDefinition);

export type {
  HabitatQueryEntity,
  HabitatQueryRecord,
} from "./registries.ts";
