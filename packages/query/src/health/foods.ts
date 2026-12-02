import { createRegistryQueries, foodRegistryDefinition } from "./registries.ts";

export const {
  list: listFoods,
  read: readFood,
  show: showFood,
} = createRegistryQueries(foodRegistryDefinition);

export type {
  FoodQueryEntity,
  FoodQueryRecord,
} from "./registries.ts";
