import path from "node:path";
import { expect, test } from "bun:test";
import type { FakeScript } from "../src/acp/testing/script";
import { writeOk } from "./e2e-harness";
import { CLOSEOUT_POLICY_WITHOUT_REVIEW, runCiFix } from "./loop-e2e-support";

const importing = CLOSEOUT_POLICY_WITHOUT_REVIEW.replace(
  "items:",
  "imports:\n  - as: ci\n    path: ci/checks.yaml\nitems:",
);
const imported = `specVersion: "0.1"
items:
  - { id: lint, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 60 }
`;

const changing = (file: string, choice = "person") =>
  runCiFix({
    failRounds: 0,
    publicUrl: "https://paws.example.test",
    repositoryConfig: `version: 1\nmerge:\n  rule_files:\n    ".agents/**": ${choice}\n`,
    mainFiles: { "ci/checks.yaml": imported, ".agents/closeout.yaml": importing },
    implement: (_run: number, worktree: string): FakeScript["steps"] => [
      writeOk(worktree, "ok\n"),
      { type: "fs_write", path: path.join(worktree, file), content: imported.replace("60", "90") },
      { type: "end" },
    ],
  });

test.each(["apps/web/.agents/checks.yaml", "ci/checks.yaml"])(
  "a pull request that changes %s waits for a person unless main leaves .agents to the checks",
  async (file) => {
    const [asked, left] = await Promise.all([changing(file), changing(file, "checks")]);
    expect(asked.state, asked.detail).toBe("awaiting_input");
    expect(asked.merged).toBe(0);
    expect(asked.questions.join("\n")).toContain(file);
    expect(left.state, left.detail).toBe("merged");
  },
  120_000,
);

test("a file beside an imported one merges on its checks", async () => {
  const result = await changing("ci/notes.yaml");
  expect(result.state, result.detail).toBe("merged");
}, 120_000);
