import { createRegistryQueries, providerRegistryDefinition } from "./registries.ts";

export const {
  list: listProviders,
  read: readProvider,
  show: showProvider,
} = createRegistryQueries(providerRegistryDefinition);

export type {
  ProviderQueryEntity,
  ProviderQueryRecord,
} from "./registries.ts";
