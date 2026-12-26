import { expect, test } from "bun:test";
import { createLinearTracker, createFakeTracker } from "../src/linear";

test.each([
  "fileFindingIssue",
  "createSubIssues",
  "createPlanProject",
  "delegatePlanIssue",
  "createAgentIssue",
])("the tracker has no %s operation", (method) => {
  const tracker = createLinearTracker({
    async query() {
      throw new Error("Unexpected call");
    },
  });
  expect(tracker).not.toHaveProperty(method);
  expect(createFakeTracker()).not.toHaveProperty(method);
});
