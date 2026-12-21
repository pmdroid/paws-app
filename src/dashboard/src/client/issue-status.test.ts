import { expect, test } from "bun:test";
import { issueStages, issueStatus, stageStrip, type IssueStatusInput } from "./issue-status";

function input(fields: Partial<IssueStatusInput> & { state?: string }): IssueStatusInput {
  const { state, ...rest } = fields;
  return {
    item: { state: (state ?? "running") as IssueStatusInput["item"]["state"], doing: undefined },
    run: { state: "running", usagePause: undefined },
    journey: { step: "implementing", tone: "now", headline: "Implementing" },
    needsPerson: false,
    ...rest,
  };
}

test("each work state gets its own status kind, glyph and text", () => {
  expect(issueStatus(input({}))).toEqual({ kind: "working", glyph: "running", label: "Working" });
  expect(issueStatus(input({ state: "queued", run: undefined }))).toMatchObject({
    kind: "waiting",
    label: "Waiting",
  });
  expect(issueStatus(input({ state: "awaiting_input" }))).toMatchObject({
    kind: "decision",
    label: "Needs your decision",
  });
  expect(issueStatus(input({ run: { state: "paused", usagePause: undefined } }))).toMatchObject({
    kind: "paused",
    label: "Paused",
  });
  expect(issueStatus(input({ state: "stopped" }))).toMatchObject({
    kind: "stopped",
    label: "Stopped",
  });
  expect(issueStatus(input({ state: "needs_human", takenOver: true }))).toMatchObject({
    kind: "stopped",
    label: "Taken over",
  });
  expect(issueStatus(input({ state: "needs_human" }))).toMatchObject({
    kind: "failed",
    glyph: "needs_human",
  });
  expect(issueStatus(input({ state: "merged" }))).toMatchObject({ kind: "done", label: "Merged" });
  expect(issueStatus(input({ state: "completed" }))).toMatchObject({ kind: "done", label: "Done" });
});

test("waiting, a required decision and a failure stay distinct", () => {
  expect(
    issueStatus(
      input({ state: "merge_queue", journey: { step: "merging", tone: "now", headline: "" } }),
    ),
  ).toMatchObject({ kind: "waiting", label: "Waiting to merge" });
  const ci = issueStatus(
    input({
      item: { state: "merge_queue", doing: undefined, mergePhase: "ci" },
      journey: { step: "ci", tone: "now", headline: "Waiting for CI" },
    }),
  );
  const decision = issueStatus(input({ needsPerson: true }));
  const failed = issueStatus(input({ verdict: "rejected" }));
  expect([ci.kind, decision.kind, failed.kind]).toEqual(["waiting", "decision", "failed"]);
  expect(new Set([ci.glyph, decision.glyph, failed.glyph]).size).toBe(3);
});

test("a run with no current report reads as unavailable rather than working", () => {
  expect(
    issueStatus(
      input({ item: { state: "running", doing: undefined, currentPhase: { kind: "unknown" } } }),
    ),
  ).toMatchObject({ kind: "unavailable", label: "Status unavailable" });
});

test("only relevant stages show, and later ones read Not reached once work stops", () => {
  const working = issueStatus(input({}));
  const plain = issueStages({
    journey: { step: "implementing", fixRounds: 0 },
    status: working,
    closeout: false,
    visualReview: false,
    ci: false,
    merge: true,
  });
  expect(plain.map((stage) => stage.id)).toEqual(["implementation", "closeout", "merge"]);
  expect(plain.map((stage) => stage.state)).toEqual(["current", "upcoming", "upcoming"]);

  const done = issueStages({
    journey: { step: "done", fixRounds: 0 },
    status: issueStatus(input({ state: "completed" })),
    closeout: false,
    visualReview: false,
    ci: false,
    merge: false,
  });
  expect(done.map((stage) => [stage.id, stage.state])).toEqual([["implementation", "done"]]);

  const stopped = issueStages({
    journey: { step: "fixing", fixRounds: 1 },
    status: issueStatus(input({ state: "stopped" })),
    closeout: true,
    visualReview: false,
    ci: true,
    merge: true,
  });
  expect(stopped.map((stage) => [stage.id, stage.state, stage.text])).toEqual([
    ["implementation", "done", "Done"],
    ["fixes", "current", "Stopped"],
    ["closeout", "not_reached", "Not reached"],
    ["ci", "not_reached", "Not reached"],
    ["merge", "not_reached", "Not reached"],
  ]);
});

test("the stage strip writes every stage as a glyph plus text and marks the current step", () => {
  const html = stageStrip(
    issueStages({
      journey: { step: "checking", fixRounds: 0 },
      status: issueStatus(input({ state: "verifying" })),
      closeout: true,
      visualReview: false,
      ci: false,
      merge: true,
    }),
  );
  expect(html).toContain('data-stage="closeout" data-stage-state="current" aria-current="step"');
  expect(html).toContain("In progress");
  expect(html.match(/data-issue-glyph=/g)?.length).toBe(3);
  expect(html).not.toContain("✓");
});
