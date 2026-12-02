import { createRegistryQueries, allergyRegistryDefinition } from "./registries.ts";

export const {
  list: listAllergies,
  read: readAllergy,
  show: showAllergy,
} = createRegistryQueries(allergyRegistryDefinition);
