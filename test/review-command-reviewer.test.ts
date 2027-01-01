import { expect, test } from "bun:test";
import type { RunAgentOptions, RunAgentResult } from "../src/acp";
import { reviewInstructions } from "../src/closeout-spec";
import { createAcpReviewer, createReviewCommandReviewer } from "../src/loop";
import { RunnerCommandSchema } from "../src/runner-protocol";

const base = "a".repeat(40);
const head = "b".repeat(40);
const request = {
  worktree: "/tmp/unused",
  taskId: "PAS-777-task",
  itemId: "independent-review",
  base,
  head,
  policyDigest: `sha256:${"c".repeat(64)}`,
  round: 1,
  candidate: { session: "implementer", model: "implementer-model", provider: "anthropic" },
};
const finding = {
  severity: "P2" as const,
  location: "src/app.ts:4",
  explanation: "dropped caller: the rename left one call site.",
  evidence: "src/app.ts still calls the old name.",
};
const finished: RunAgentResult = {
  role: "reviewer",
  stopReason: "end_turn",
  timedOut: false,
  cancelled: false,
  authRequired: false,
  agentExited: true,
  identity: { session: "thread-1", model: "gpt-review", provider: "openai" },
};

function reviewer(
  outcome: RunAgentResult,
  text: string,
  decisions?: readonly string[],
  requestedThrough?: string,
  acceptance?: { hash: string; scenarios: { id: string; text: string }[] },
) {
  const calls: RunAgentOptions[] = [];
  const review = createReviewCommandReviewer({
    pawsRoot: "/tmp/unused",
    launch: () => ({}),
    brief: "Required output: `secret-brief`",
    acceptance,
    ...(decisions ? { decisions } : {}),
    requestedThrough: (profile) => (profile?.agent === "codex" ? requestedThrough : "wrong"),
    profiles: async () => ({
      implementer: { agent: "claude", model: "opus" },
      reviewer: { agent: "codex", model: "gpt-review" },
    }),
    async agentRunner(options) {
      calls.push(options);
      await options.onEvent?.({
        type: "session_update",
        sessionId: "thread-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
      return outcome;
    },
  });
  return { review, calls };
}

test("the live gate's reviewer asks the item's runner for the review command of base..head", async () => {
  const { review, calls } = reviewer(finished, JSON.stringify({ findings: [finding] }));
  const result = await review.review(request);
  expect(result).toEqual({
    session: "thread-1",
    model: "gpt-review",
    provider: "openai",
    findings: [finding],
  });
  expect(
    await reviewer(finished, JSON.stringify({ findings: [] }), undefined, "North").review.review(
      request,
    ),
  ).toMatchObject({
    provider: "openai",
    requestedThrough: "North",
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    role: "reviewer",
    profile: { agent: "codex", model: "gpt-review" },
    readOnly: true,
    checkpoint: false,
    mainSha: base,
    reviewCommand: { base, brief: "Required output: `secret-brief`" },
  });
  expect(calls[0]!.reviewCommand).not.toHaveProperty("earlier");
  expect(calls[0]!.prompt).toBe(
    [
      `Review ${base}..${head} with the agent's review command.`,
      "",
      reviewInstructions({ brief: "Required output: `secret-brief`" }),
    ].join("\n"),
  );
});

test("a later round's review command carries the earlier rounds' findings", async () => {
  const { review, calls } = reviewer(finished, JSON.stringify({ findings: [] }));
  const earlier = [
    {
      severity: "P1" as const,
      location: "src/app.ts:4",
      explanation: "dropped caller",
      head: "c".repeat(40),
      status: "open" as const,
    },
  ];
  await review.review({ ...request, earlier });
  expect(calls[0]!.reviewCommand).toEqual({
    base,
    brief: "Required output: `secret-brief`",
    earlier,
  });
});

test("a review command that fails or returns no findings array blocks the review", async () => {
  await expect(
    reviewer(
      { ...finished, stopReason: "error", errorMessage: "codex exec review exited 1" },
      "",
    ).review.review(request),
  ).rejects.toThrow("codex exec review exited 1");
  await expect(reviewer(finished, "Looks good.").review.review(request)).rejects.toThrow(
    "Invalid review findings",
  );
  await expect(reviewer(finished, "[]").review.review(request)).rejects.toThrow(
    "expected a review object",
  );
  const { identity: _identity, ...anonymous } = finished;
  await expect(reviewer(anonymous, "[]").review.review(request)).rejects.toThrow(
    "concrete session model",
  );
});

test("reviewers include human decisions in prompts and pass the strict runner schema", async () => {
  const decisions = ["Use existing Postgres table", "Skip backfill"];
  const { review, calls } = reviewer(finished, JSON.stringify({ findings: [] }), decisions);
  await review.review(request);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.prompt).toContain("# Decisions already made");
  expect(calls[0]!.prompt).toContain("- Use existing Postgres table");
  expect(calls[0]!.prompt).toContain("- Skip backfill");
  expect(calls[0]!.reviewCommand?.brief).toContain("## Decisions already made");
  expect(calls[0]!.reviewCommand?.brief).toContain("- Use existing Postgres table");
  expect(calls[0]!.reviewCommand?.brief).toContain("## Issue context");
  expect(calls[0]!.reviewCommand?.brief).toContain("Required output: `secret-brief`");

  const parsed = RunnerCommandSchema.safeParse({
    id: "command-1",
    runnerId: "runner-1",
    workspaceId: "workspace-1",
    issuedAt: 1000,
    expiresAt: 2000,
    type: "review",
    runId: "run-1",
    itemId: "item-1",
    generation: 1,
    repository: {
      id: "acme/widgets",
      baseSha: head,
    },
    profile: { agent: "codex", model: "gpt-review" },
    prompt: calls[0]!.prompt,
    reviewCommand: calls[0]!.reviewCommand,
  });
  expect(parsed.success).toBe(true);

  const acpCalls: RunAgentOptions[] = [];
  const acpReview = createAcpReviewer({
    pawsRoot: "/tmp/unused",
    launch: () => ({}),
    brief: "Issue: PAS-777",
    decisions,
    profiles: async () => ({
      implementer: { agent: "claude", model: "opus" },
      reviewer: { agent: "opencode", model: "opencode/review" },
    }),
    async agentRunner(options) {
      acpCalls.push(options);
      await options.onEvent?.({
        type: "session_update",
        sessionId: "thread-2",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[]" } },
      });
      return finished;
    },
  });
  await acpReview.review(request);
  expect(acpCalls).toHaveLength(1);
  expect(acpCalls[0]!.prompt).toContain("# Decisions already made");
  expect(acpCalls[0]!.prompt).toContain("- Use existing Postgres table");
  expect(acpCalls[0]!.prompt).toContain("- Skip backfill");
});

test("the server binds answers to the frozen points and verifies scope decisions", async () => {
  const acceptance = {
    hash: "f".repeat(64),
    scenarios: Array.from({ length: 22 }, (_, i) => ({
      id: `scenario-${i + 1}`,
      text: "An issue point " + i,
    })),
  };
  const settled = "Defer the API until next week";
  const issueMatch = {
    hash: acceptance.hash,
    points: acceptance.scenarios
      .slice(0, 20)
      .map(({ id }, i) => ({
        id,
        verdict: i < 2 ? "settled" : "met",
        proof: i === 0 ? settled : i === 1 ? "Invented decision" : i === 2 ? "" : "test-retry",
        reason: "Reviewed the API",
      }))
      .reverse(),
    notAskedFor: [],
    notChecked: 0,
  };
  const { review, calls } = reviewer(
    finished,
    JSON.stringify({ findings: [], issueMatch }),
    [settled],
    undefined,
    acceptance,
  );
  const result = await review.review(request);
  expect(calls[0]?.reviewCommand?.acceptance?.scenarios).toHaveLength(20);
  expect(result.issueMatch?.notChecked).toBe(2);
  expect(result.issueMatch?.points).toHaveLength(20);
  expect(result.issueMatch?.points.slice(0, 4).map((p) => p.verdict)).toEqual([
    "settled",
    "unclear",
    "unclear",
    "met",
  ]);
  const off = await review.review({ ...request, issueMatch: "off" });
  expect(off.issueMatch).toBeUndefined();
  expect(calls[1]?.reviewCommand?.acceptance).toBeUndefined();
  expect(calls[1]?.prompt).not.toContain("An issue point");
  const stale = reviewer(
    finished,
    JSON.stringify({ findings: [finding], issueMatch }),
    [],
    undefined,
    { ...acceptance, hash: "a".repeat(64) },
  );
  expect(await stale.review.review(request)).toMatchObject({
    findings: [finding],
    issueMatch: { notChecked: 22, points: [] },
  });
});
