import path from "node:path";

import { expect, test } from "bun:test";

import { writeOk } from "./e2e-harness";

import {
  runCiFix,
  PRE_EXISTING_P1,
  toolCall,
  LIVE_LINE_MS,
  SUGGESTED_P2,
  SECOND_P2,
  OWN_TURN,
  finalMessage,
  idOf,
  CHANGED_LINE_P1,
  lines,
} from "./loop-e2e-support";

test("a work run shows the latest tool call as one live line per window and skips a repeat", async () => {
  const result = await runCiFix({
    failRounds: 0,
    liveLineMs: LIVE_LINE_MS,
    implement: (_run, worktree) => [
      ...Array.from({ length: 9 }, (_, index) => toolCall("read", `src/a/file${index}.ts`)),
      toolCall("read", "src/linear/webhook.ts", LIVE_LINE_MS * 2),
      toolCall("edit", "src/linear/webhook.ts", LIVE_LINE_MS * 2),
      toolCall("edit", "src/linear/webhook.ts", LIVE_LINE_MS * 2),
      writeOk(worktree, "ok\n"),
      { type: "end" },
    ],
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.prompts[0]).toContain(
    "Call post_update when a step of your plan completes or changes, when you find something that matters (a cause, a constraint, a failing or passing check), and when you are blocked.",
  );
  expect(result.live, result.detail).toEqual([
    { action: "Reading", parameter: "linear/webhook.ts" },
    { action: "Editing", parameter: "linear/webhook.ts" },
  ]);
  expect(JSON.stringify(result.activities)).not.toContain("private");
}, 120_000);

test("tool calls after the pull request response post no live line", async () => {
  const result = await runCiFix({
    failRounds: 1,
    liveLineMs: LIVE_LINE_MS,
    implement: (run, worktree) => [
      toolCall(run === 1 ? "read" : "edit", `src/round${run}.ts`, LIVE_LINE_MS * 2),
      toolCall("execute", `src/round${run}.ts`, LIVE_LINE_MS * 2),
      writeOk(worktree, `ok-${run}\n`),
      { type: "end" },
    ],
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(2);
  expect(result.live, result.detail).toEqual([
    { action: "Reading", parameter: "src/round1.ts" },
    { action: "Running", parameter: "a command" },
  ]);
  const opened = result.activities.findIndex(
    (activity) => activity.kind === "response" && activity.body.includes("Opened"),
  );
  expect(
    result.activities.slice(opened + 1).filter((activity) => activity.kind === "action"),
    result.detail,
  ).toEqual([]);
}, 120_000);

test("a CI restart hands the below-failOn finding as a suggestion, and list_checks lists it apart from pending", async () => {
  const result = await runCiFix({
    failRounds: 1,
    findings: (round) => (round === 1 ? [PRE_EXISTING_P1, SUGGESTED_P2] : [PRE_EXISTING_P1]),
    implement: (run, worktree) => [
      writeOk(worktree, `ok-${run}\n`),
      ...(run === 2 ? [{ type: "list_checks" } as const] : []),
      { type: "end" },
    ],
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(2);
  const prompt = result.prompts[1]!;
  expect(prompt).toContain("Suggested review findings:");
  expect(prompt).toContain(
    "These review findings didn't block. For each one, decide whether to fix it in this pull request. Fix it if it's a real bug in code you changed and the fix is small and safe. Otherwise leave it and say why in one sentence.",
  );
  const id = idOf(prompt, "ok.txt:1");
  expect(prompt.indexOf(id)).toBeLessThan(prompt.indexOf("These review findings didn't block"));
  expect(prompt).not.toContain("README.md:1");
  expect(result.prompts[0]).not.toContain("Suggested review findings");
  const report = JSON.parse(result.closeouts[1]![0]!) as {
    pending: string[];
    suggested: { id: string; location: string }[];
  };
  expect(report.suggested).toEqual([expect.objectContaining({ id, location: "ok.txt:1" })]);
  expect(report.pending).not.toContain(id);
}, 120_000);

test("with off, a CI restart hands no suggestions", async () => {
  const result = await runCiFix({
    failRounds: 1,
    repositoryConfig: "version: 1\nmerge:\n  suggested_findings: off\n",
    findings: (round) => (round === 1 ? [PRE_EXISTING_P1, SUGGESTED_P2] : [PRE_EXISTING_P1]),
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(2);
  expect(result.prompts[1]).not.toContain("Suggested review findings");
  expect(result.pullBodies[0]).toContain("(adversarial-review, below failOn)");
}, 120_000);

test("with own_turn, a suggestion turn that changes nothing keeps the accepted head and records the declines", async () => {
  const during = { merged: -1, reviews: -1 };
  const result = await runCiFix({
    failRounds: 0,
    repositoryConfig: OWN_TURN,
    findings: () => [SUGGESTED_P2, SECOND_P2],
    implement: (run, worktree, seen) => {
      if (run === 1) return [writeOk(worktree, "grant\nmetadata\n"), { type: "end" }];
      during.merged = seen.merged;
      during.reviews = seen.reviews;
      return [
        finalMessage(
          `Finding decisions\n${idOf(seen.prompt, "ok.txt:1")} declined: needs a schema change\n${idOf(seen.prompt, "ok.txt:2")} declined: the path is never rewritten here`,
        ),
        { type: "end" },
      ];
    },
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(2);
  expect(result.prompts[1]).toContain("Closeout accepted this head.");
  expect(result.prompts[1]).toContain("Suggested review findings:");
  expect(during.merged).toBe(0);
  expect(result.reviewerLaunches, result.detail).toBe(during.reviews);
  expect(result.merged).toBe(1);
  const body = result.pullBodies.at(-1)!;
  expect(body).toContain("(adversarial-review, below failOn; declined: needs a schema change)");
  expect(body).toContain(
    "(adversarial-review, below failOn; declined: the path is never rewritten here)",
  );
  const responses = result.activities.filter((activity) => activity.kind === "response");
  expect(responses, result.detail).toHaveLength(2);
  expect(
    result.activities.slice(result.activities.indexOf(responses[0]!) + 1),
    result.detail,
  ).toEqual([responses[1]!]);
}, 120_000);

test("with own_turn, a suggestion turn that commits gets a full Closeout; a fix the next review omits stays pending verification and a decline keeps its reason", async () => {
  const during = { reviews: -1 };
  const result = await runCiFix({
    failRounds: 0,
    repositoryConfig: OWN_TURN,
    findings: (round) =>
      round === 1 ? [PRE_EXISTING_P1, SUGGESTED_P2, SECOND_P2] : [PRE_EXISTING_P1, SECOND_P2],
    implement: (run, worktree, seen) => {
      if (run === 1) return [writeOk(worktree, "grant\nmetadata\n"), { type: "end" }];
      during.reviews = seen.reviews;
      return [
        writeOk(worktree, "fixed grant\nmetadata\n"),
        finalMessage(
          `Finding decisions\n${idOf(seen.prompt, "ok.txt:1")} fixed: keep the grant's resource\n${idOf(seen.prompt, "ok.txt:2")} declined: needs a schema change`,
        ),
        { type: "end" },
      ];
    },
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(2);
  expect(result.prompts[1]).not.toContain("README.md:1");
  expect(result.reviewerLaunches, result.detail).toBeGreaterThan(during.reviews);
  const body = result.pullBodies.at(-1)!;
  expect(body).toMatch(
    /`ok\.txt:1` .* \(adversarial-review, below failOn; fixed in [0-9a-f]{7}, pending verification\)/,
  );
  expect(body).toContain("(adversarial-review, below failOn; declined: needs a schema change)");
  expect(body).toContain("(adversarial-review, pre-existing)");
}, 120_000);

test("a fixed claim the next review still reports stays unresolved, pending verification", async () => {
  const result = await runCiFix({
    failRounds: 0,
    repositoryConfig: OWN_TURN,
    findings: () => [SUGGESTED_P2],
    implement: (run, worktree, seen) => {
      if (run === 1) return [writeOk(worktree, "grant\nmetadata\n"), { type: "end" }];
      return [
        writeOk(worktree, "fixed grant\nmetadata\n"),
        finalMessage(
          `## Finding decisions\n${idOf(seen.prompt, "ok.txt:1")} fixed: keep the grant's resource`,
        ),
        { type: "end" },
      ];
    },
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(2);
  expect(result.pullBodies.at(-1)!).toMatch(
    /`ok\.txt:1` .* \(adversarial-review, below failOn; fixed in [0-9a-f]{7}, pending verification\)/,
  );
}, 120_000);

test("a candidate past the line limit gets one narrowing restart before its next review round", async () => {
  const result = await runCiFix({
    failRounds: 0,
    findings: (round) => (round <= 2 ? [CHANGED_LINE_P1] : []),
    implement: (run, worktree) => [
      writeOk(worktree, `ok-${run}\n`),
      { type: "fs_write", path: path.join(worktree, "admission.txt"), content: lines(900) },
      { type: "end" },
    ],
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(3);
  const [, narrowing, fix] = result.prompts;
  expect(narrowing).toContain(
    "Paws stopped the next fix round: the change grew to 901 changed lines in 2 files, past the 800-line limit.",
  );
  expect(narrowing).toContain("Narrow the change back to the issue before you fix anything.");
  expect(narrowing).toContain("Added since the base:");
  expect(narrowing).toContain("- admission.txt (+900 −0)");
  expect(narrowing).toContain("ok.txt:1");
  expect(fix).not.toContain("Paws stopped the next fix round");
  expect(fix).toContain("ok.txt:1");
}, 120_000);

test("a candidate under the line limit gets the usual fix round", async () => {
  const result = await runCiFix({
    failRounds: 0,
    findings: (round) => (round === 1 ? [CHANGED_LINE_P1] : []),
    implement: (run, worktree) => [
      writeOk(worktree, `ok-${run}\n`),
      { type: "fs_write", path: path.join(worktree, "admission.txt"), content: lines(700) },
      { type: "end" },
    ],
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(2);
  expect(result.prompts[1]).not.toContain("Paws stopped the next fix round");
  expect(result.prompts[1]).toContain("ok.txt:1");
}, 120_000);

test("the question when review rounds run out lists the diff size per round", async () => {
  const result = await runCiFix({
    failRounds: 0,
    publicUrl: "https://paws.example",
    findings: () => [CHANGED_LINE_P1],
    implement: (run, worktree) => [
      writeOk(worktree, `ok-${run}\n`),
      { type: "fs_write", path: path.join(worktree, "admission.txt"), content: lines(run * 40) },
      { type: "end" },
    ],
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.implementRuns, result.detail).toBe(3);
  expect(result.questions.at(-1)).toMatch(
    /Diff size per round: [0-9a-f]{7} 41 lines in 2 files, [0-9a-f]{7} 81 lines in 2 files, [0-9a-f]{7} 121 lines in 2 files\./,
  );
}, 120_000);
