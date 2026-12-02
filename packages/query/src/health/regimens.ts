import { createRegistryQueries, regimenRegistryDefinition } from "./registries.ts";

export const {
  list: listRegimens,
  read: readRegimen,
  show: showRegimen,
} = createRegistryQueries(regimenRegistryDefinition);
