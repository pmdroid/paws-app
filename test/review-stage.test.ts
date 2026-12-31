import { expect, test } from "bun:test";
import type { ReviewRequest, ReviewResult } from "../src/closeout";
import type { Finding } from "../src/closeout-spec";
import { isIndependentOfImplementer, runReviewStage } from "../src/loop/review-stage";
import { installStage } from "../src/loop/stage-context";
import { reviewStage } from "../src/plugins";
import { attempt, stage, stageFixture } from "./stage-fixture";

const request: ReviewRequest = {
  worktree: "/checkout",
  taskId: "item",
  itemId: "review",
  base: "a".repeat(40),
  head: "b".repeat(40),
  policyDigest: `sha256:${"c".repeat(64)}`,
  round: 1,
  candidate: { session: "implementer", model: "one", provider: "acme" },
};
const finding = (severity: Finding["severity"]): Finding => ({
  severity,
  location: "src/widgets.ts:1",
  explanation: "Sorts by name",
  evidence: "The brief asks for size",
});
const reviewed = (findings: Finding[]): ReviewResult => ({
  session: "reviewer",
  model: "two",
  provider: "acme",
  tokens: 7,
  findings,
});

test("the review stage hands the whole request to one reviewer turn and keeps its result", async () => {
  for (const findings of [[], [finding("P3"), finding("P0")]]) {
    const requests: ReviewRequest[] = [];
    const result = await runReviewStage(request, {
      async review(given) {
        requests.push(given);
        return reviewed(findings);
      },
    });
    expect(result).toEqual(reviewed(findings));
    expect(requests).toEqual([request]);
  }
});

test("Closeout gets the reviewer's own error, so it can still retry and name the fault", async () => {
  const fault = new Error("429 too many requests");
  expect(
    await runReviewStage(request, { review: () => Promise.reject(fault) }).catch((e) => e),
  ).toBe(fault);
});

test("a stage can't drop or change a finding, skip the reviewer or run it twice", async () => {
  const reviewer = { review: async () => reviewed([finding("P1")]) };
  const pass = { kind: "pass", evidence: [] } as const;
  const run = (body: typeof reviewStage.run) => runReviewStage(request, reviewer, { run: body });
  expect(run(async () => pass)).rejects.toThrow("returned without a review");
  expect(
    run(async (_, context) => {
      await context.runReviewer();
      return pass;
    }),
  ).rejects.toThrow("changed the reviewer's findings");
  expect(
    run(async (_, context) => {
      await context.runReviewer();
      await context.runReviewer();
      return pass;
    }),
  ).rejects.toThrow("already ran its reviewer");
  expect(
    run(async (_, context) => {
      await Promise.all([context.runReviewer(), context.runReviewer()]);
      return pass;
    }),
  ).rejects.toThrow("already ran its reviewer");
  for (const findings of [[], [finding("P3")]])
    expect(
      run(async (_, context) => {
        await context.runReviewer();
        return { kind: "send_back", findings, evidence: [] };
      }),
    ).rejects.toThrow("changed the reviewer's findings");
  expect(
    run(async (_, context) => {
      await context.runReviewer();
      return { kind: "fail", code: "no" };
    }),
  ).rejects.toThrow("returned fail for a finished review");
});

test("only the built-in review stage gets the reviewer, and it declares its independence", async () => {
  expect(isIndependentOfImplementer(reviewStage)).toBe(true);
  expect(isIndependentOfImplementer({})).toBe(false);
  const other = installStage(
    stage(["runReviewer"], async () => ({ kind: "pass", evidence: [] })),
    {},
  );
  expect(other(attempt, stageFixture().host)).rejects.toThrow("cannot use runReviewer");
});
