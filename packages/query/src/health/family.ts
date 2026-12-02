import { createRegistryQueries, familyRegistryDefinition } from "./registries.ts";

export const {
  list: listFamilyMembers,
  read: readFamilyMember,
  show: showFamilyMember,
} = createRegistryQueries(familyRegistryDefinition);
