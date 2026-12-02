import assert from "node:assert/strict";

import { test } from "vitest";
import { VaultCliError } from "@murphai/operator-config/vault-cli-errors";

import {
  normalizeRepeatableEnumFlagOption,
  normalizeRepeatableFlagOption,
  normalizeRepeatableTextFlagOption,
} from "../src/option-utils.ts";

test("rejections carry only a hidden, read-only CLI timing class", () => {
  for (const [rejection, run] of [
    ["comma_delimited", () => normalizeRepeatableFlagOption(["goal,condition"], "kind")],
    ["unsupported_value", () => normalizeRepeatableEnumFlagOption(["allergy"], "record-type", ["goal"])],
  ] as const) {
    assert.throws(run, (error: unknown) => {
      assert.ok(error instanceof VaultCliError);
      assert.equal(error.code, "invalid_option");
      assert.deepEqual(Object.getOwnPropertyDescriptor(error, "cliTimingRejection"),
        { value: rejection, writable: false, enumerable: false, configurable: false });
      const bare = new VaultCliError("invalid_option", error.message);
      assert.deepEqual(Object.keys(error), Object.keys(bare));
      assert.equal(JSON.stringify(error), JSON.stringify(bare));
      return true;
    });
  }
});

test("normalizeRepeatableTextFlagOption preserves commas inside prose values", () => {
  assert.deepEqual(
    normalizeRepeatableTextFlagOption([
      " Stop during driving, cycling, cooking, tools, or sleep. ",
      "Stop during driving, cycling, cooking, tools, or sleep.",
    ]),
    ["Stop during driving, cycling, cooking, tools, or sleep."],
  );
});
