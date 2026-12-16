import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { FakeStep } from "../src/acp/testing/script";
import { REVIEW_COMMAND_RULE } from "../src/closeout-spec";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
import { runProof, type LaunchInput, type Proof } from "./proofs/harness";

const roots: string[] = [];
const saved = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const REVIEW_POLICY = `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: independent-review
    kind: review
    gate: beforePR
    skill: .agents/skills/review/SKILL.md
    failOn: P1
    independence:
      differentSession: true
      differentModel: true
`;

const REVIEW_SKILL = `---
name: review
description: Review candidate changes.
---
Review the change.
`;

function commitChange(worktree: string): FakeStep[] {
  return [
    { type: "fs_write", path: join(worktree, "widgets.txt"), content: "12\n" },
    { type: "terminal", command: "git", args: ["add", "widgets.txt"], cwd: worktree },
    {
      type: "terminal",
      command: "git",
      args: [
        "-c",
        "user.name=Acme Agent",
        "-c",
        "user.email=agent@acme.test",
        "commit",
        "-q",
        "-m",
        "Update widgets count",
      ],
      cwd: worktree,
    },
  ];
}

async function runReviewScenario(options: { askQuestion: boolean }) {
  const { root, env } = throwawayEnvironment();
  roots.push(root);
  const { PATH: _path, ...rest } = env;
  Object.assign(process.env, rest);
  const reviewLaunches: LaunchInput[] = [];
  const questionBody = "AGENT_QUESTION_BODY_DO_NOT_LEAK: Which storage layout should we use?";
  const chosenLabel = "Keep single-table layout";
  const chosenValue = "single_table";

  const proof: Proof = {
    covers: [],
    summary: "",
    files: { ".agents/skills/review/SKILL.md": REVIEW_SKILL },
    policy: REVIEW_POLICY,
    agent(input) {
      if (input.purpose === "review") {
        reviewLaunches.push(input);
        return [
          {
            type: "update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "[]" },
            },
          },
        ];
      }
      if (input.purpose !== "implement") return [];
      if (options.askQuestion && !input.prompt.includes(chosenValue)) {
        return [
          {
            type: "ask_team",
            question: questionBody,
            options: [
              { label: chosenLabel, value: chosenValue },
              { label: "Split into two tables", value: "two_tables" },
            ],
          },
        ];
      }
      return commitChange(input.worktree);
    },
    async run(run) {
      await run.delegate();
      if (options.askQuestion) {
        await run.waitFor(
          "the item waits for the human decision",
          async () => (await run.itemState()) === "awaiting_input",
          30_000,
        );
        await run.answerInLinear(chosenLabel);
      }
      await run.waitFor(
        "the item finishes verification",
        async () =>
          ["merged", "merge_queue", "failed", "manual", "cancelled"].includes(
            (await run.itemState()) ?? "",
          ),
        60_000,
      );
    },
  };

  const result = await runProof("review-decisions", proof, root);
  return { result, reviewLaunches, questionBody, chosenLabel };
}

test("Closeout review prompt includes authorized answered human decisions without agent question text", async () => {
  const { reviewLaunches, questionBody, chosenLabel } = await runReviewScenario({
    askQuestion: true,
  });
  expect(reviewLaunches.length).toBeGreaterThanOrEqual(1);
  const prompt = reviewLaunches[0]!.prompt;
  expect(prompt).toContain("# Decisions already made");
  expect(prompt).toContain(`- ${chosenLabel}`);
  expect(prompt).toContain(REVIEW_COMMAND_RULE);
  expect(prompt).not.toContain(questionBody);
}, 60_000);

test("Closeout review prompt stays unchanged when no human decisions were answered", async () => {
  const { reviewLaunches } = await runReviewScenario({ askQuestion: false });
  expect(reviewLaunches.length).toBeGreaterThanOrEqual(1);
  const prompt = reviewLaunches[0]!.prompt;
  expect(prompt).not.toContain("Decisions already made");
  expect(prompt).toContain("# Issue brief");
  expect(prompt).toContain(REVIEW_COMMAND_RULE);
}, 60_000);
