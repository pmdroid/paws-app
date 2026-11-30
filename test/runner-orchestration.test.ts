import { expect, test } from "bun:test";
import { RUNNER_ORCHESTRATION_SCENARIOS } from "./local/runner-orchestration";
import { RUNNER_ORCHESTRATION_PARTS, runnerOrchestrationTests } from "./runner-orchestration-suite";

test("remote orchestration parts cover every scenario once", () => {
  expect(RUNNER_ORCHESTRATION_PARTS.flatMap((entry) => entry.scenarios).toSorted()).toEqual(
    [...RUNNER_ORCHESTRATION_SCENARIOS].toSorted(),
  );
  expect(RUNNER_ORCHESTRATION_PARTS.reduce((sum, entry) => sum + entry.observations, 0)).toBe(36);
});

runnerOrchestrationTests(0);
