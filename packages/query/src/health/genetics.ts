import { createRegistryQueries, geneticsRegistryDefinition } from "./registries.ts";

export const {
  list: listGeneticVariants,
  read: readGeneticVariant,
  show: showGeneticVariant,
} = createRegistryQueries(geneticsRegistryDefinition);
