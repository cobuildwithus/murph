import { habitQuestionsV1 } from "@murphai/contracts";
import { lookup, model } from "./model";

type Codes = Readonly<Record<string, string | number | null>>;
type Attests = Readonly<Record<string, boolean>>;
export type Habit = {
  question: string;
  options: Codes;
  legacy?: Codes;
  legacy_interpretation?: Codes;
  hint?: string;
  attests: Attests;
  legacy_attests?: Attests;
  answer_attests?: Readonly<Record<string, Attests>>;
  ask_ages?: readonly number[];
  ages?: readonly number[];
  sexes?: readonly string[];
  days?: number | null;
};

export function habitSpec(key: unknown) {
  return lookup<Habit>(habitQuestionsV1, key);
}

export function habitDays(key: unknown) {
  return lookup(model.evidence.factors, key)?.days ?? habitSpec(key)?.days;
}
