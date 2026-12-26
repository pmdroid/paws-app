import { expect, test } from "bun:test";
import { classifyCiFailure } from "./ci-result";

const step = (name: string, conclusion = "failure") => ({ name, conclusion });
const setUp = step("Set up job", "success");
const atContainers = {
  conclusion: "failure",
  steps: [setUp, step("Initialize containers"), step("Complete job", "success")],
};
const atTests = { conclusion: "failure", steps: [setUp, step("Run bun test")] };

test.each([
  [
    "every failed job stopped at Initialize containers",
    [atContainers, atContainers],
    "infrastructure",
  ],
  [
    "a job failed before it reported any step",
    [{ conclusion: "FAILURE", steps: [] }],
    "infrastructure",
  ],
  ["a failed bun test step", [atTests], "repository"],
  ["one infrastructure and one repository failure", [atContainers, atTests], "repository"],
  ["a job without steps data", [{ conclusion: "failure", steps: null }], "repository"],
  ["a cancelled job", [{ ...atContainers, conclusion: "cancelled" }], "repository"],
  ["no failed jobs", [], "repository"],
  [
    "a cleanup step ran after the setup failure",
    [{ ...atContainers, steps: [...atContainers.steps, step("Run upload-artifact", "success")] }],
    "infrastructure",
  ],
  [
    "a repository step passed before Complete job failed",
    [
      {
        conclusion: "failure",
        steps: [setUp, step("Run bun test", "success"), step("Complete job")],
      },
    ],
    "repository",
  ],
] as const)("classifyCiFailure: %s", (_name, jobs, expected) => {
  expect(classifyCiFailure(jobs)).toBe(expected);
});

test("classifyCiFailure: unreadable jobs fail safe to repository", () => {
  expect(classifyCiFailure(null)).toBe("repository");
});
