import { expect, test } from "bun:test";
import policySchema from "../schema/policy.schema.json" with { type: "json" };
import { schemaSummaryDrift } from "./schema-summary";

test("the policy summary agents read matches the schema", () => {
  expect(schemaSummaryDrift(policySchema)).toBeUndefined();
});
