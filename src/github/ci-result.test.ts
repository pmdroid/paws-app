import { expect, test } from "bun:test";
import { candidateTestResult } from "./ci-result";

const expected = { sha: "a".repeat(40), runId: 1, attempt: 2, conclusion: "success" };
function receipt() {
  return {
    sha: expected.sha,
    run_id: 1,
    run_attempt: 2,
    jobs: [
      ...Array.from({ length: 6 }, (_, i) => ({
        name: `test (${i + 1}/6)`,
        conclusion: "success",
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        name: `test (postgres ${i + 1}/3)`,
        conclusion: "success",
      })),
    ],
  };
}

test("accepts an exact candidate receipt with every successful shard", () => {
  expect(candidateTestResult(receipt(), expected)).toEqual({ state: "passed" });
});
test("rejects a different SHA, run, attempt, or absent artifact", () => {
  for (const body of [
    undefined,
    { ...receipt(), sha: "b".repeat(40) },
    { ...receipt(), run_id: 3 },
    { ...receipt(), run_attempt: 1 },
  ])
    expect(candidateTestResult(body, expected)).toEqual({ state: "unverified" });
});
test("rejects missing, skipped and duplicate shards", () => {
  const body = receipt();
  body.jobs.pop();
  expect(candidateTestResult(body, expected)).toEqual({ state: "unverified" });
  const skipped = receipt();
  skipped.jobs[0]!.conclusion = "skipped";
  expect(candidateTestResult(skipped, expected)).toEqual({ state: "unverified" });
  const duplicate = receipt();
  duplicate.jobs.push(duplicate.jobs[0]!);
  expect(candidateTestResult(duplicate, expected)).toEqual({ state: "unverified" });
});
test("reports failing jobs and cancellation without accepting the candidate", () => {
  const body = receipt();
  body.jobs[0]!.conclusion = "failure";
  expect(candidateTestResult(body, { ...expected, conclusion: "failure" })).toEqual({
    state: "failed",
    jobs: ["test (1/6)"],
  });
  expect(candidateTestResult(body, { ...expected, conclusion: "cancelled" })).toEqual({
    state: "cancelled",
  });
});
