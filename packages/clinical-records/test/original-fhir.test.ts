import { expect, it } from "vitest";
import { indexOriginalClinicalResources } from "../src/original-fhir.ts";

it("compares complete resource tokens without conflating rounded values, duplicate keys or ordered arrays", () => {
  const subject = (fields: string) => indexOriginalClinicalResources('[{"resourceType":"Observation","id":"one",' + fields + '}]').get("Observation/one");
  expect(subject('"a":1,"b":{"c":true,"x":"y"}') === subject('"b":{"x":"y","c":true},"a":1')).toBe(true);
  expect(subject('"a":12') === subject('"a":12.0000000000000000001')).toBe(false);
  expect(subject('"a":[1,2]') === subject('"a":[2,1]')).toBe(false);
  expect(subject('"a":null') === subject('"a":false')).toBe(false);
  expect(subject('"a":1,"\\u0061":1')).toBeUndefined();
});
