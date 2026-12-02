import { createRegistryQueries, recipeRegistryDefinition } from "./registries.ts";

export const {
  list: listRecipes,
  read: readRecipe,
  show: showRecipe,
} = createRegistryQueries(recipeRegistryDefinition);

export type {
  RecipeQueryEntity,
  RecipeQueryRecord,
} from "./registries.ts";
