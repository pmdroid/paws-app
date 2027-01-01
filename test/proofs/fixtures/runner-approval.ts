import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import agentPictures from "../../../packages/plugin-agent-pictures/src/index";
import { candidateRef, git, mirrorPath } from "../../../src/acp";
import type { FakeStep } from "../../../src/acp/testing/script";
import {
  createCloseoutGate,
  createFakeCloseoutGate,
  sessionCloseoutPath,
} from "../../../src/closeout";
import { getLinkAsk, listWorkItems, recordItemCandidate } from "../../../src/db";
import { setJournalSink } from "../../../src/journal";
import { parseRepositoryConfig } from "../../../src/repository-config";
import { gitIdentity } from "../../e2e-harness";
import { agentsYaml } from "../../fixture-agents";
import { runnerCheckout } from "../../helpers";
import candidateCi, { checks } from "../candidate-ci-shards";
import { ACME, type LaunchInput, type Proof } from "../harness";
import { checksOf } from "../../closeout-runner";

/* Why: A change here needs a person before the merge, whatever the repository's settings say. */
const RULE_FILE = ".agents/notes.md";

/* Why: Commits the change, then publishes the screenshot the visual review asks about. */
function publishScreenshot(input: LaunchInput): FakeStep[] {
  return [
    {
      type: "terminal",
      command: "python3",
      cwd: input.worktree,
      args: [
        "-c",
        `
from pathlib import Path
from subprocess import run
Path("widgets.txt").write_text("12\\n")
run(["git", "add", "widgets.txt"], check=True)
run(["git", "-c", "user.name=Proof", "-c", "user.email=proof@example.test", "commit", "-m", "Count widgets"], check=True)
Path("review.png").write_bytes(bytes.fromhex("89504e470d0a1a0a") + b"x" * 8)
`,
      ],
    },
    { type: "publish_artifact", path: "review.png", checkId: "visual-review" },
  ];
}

export function runnerApproval(mode: "risk" | "visual" | "missing" | "moved"): Proof {
  const visualReview = mode === "visual";
  const reruns = mode === "missing" || mode === "moved";
  const calls = createFakeCloseoutGate();
  let taskId = "";
  return {
    ...candidateCi,
    covers: ["src/loop/orchestrator.ts", "src/loop/risk-approval.ts", "src/loop/visual-review.ts"],
    summary: "Runner-backed approvals use the report for the current head or run fresh checks.",
    ciPending: true,
    publicUrl: "https://paws.example",
    storeEvidence: visualReview,
    files: { ".gitignore": "*.png\n", ".rulecheck/rules/proof.yaml": "proof\n" },
    readRepositoryConfig: async () => parseRepositoryConfig(agentsYaml()),
    policy: `specVersion: "0.1"
items:
  - { id: test, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 10 }
${visualReview ? "  - { id: visual-review, kind: evidence, gate: beforePR, media: [image], minimum: 1 }\n  - { id: look, kind: agent-pictures, gate: beforePR, after: [visual-review], config: { evidence: visual-review } }\n" : ""}`,
    ...(visualReview
      ? { verifyStages: [{ plugin: agentPictures(), displayName: "Agent pictures" }] }
      : {}),
    agent(input) {
      if (input.purpose !== "implement") return candidateCi.agent(input);
      const worktree = runnerCheckout(process.env.PAWS_HOME!, input.itemId);
      if (visualReview) return publishScreenshot({ ...input, worktree });
      return [
        { type: "fs_write", path: join(worktree, RULE_FILE), content: "One shelf.\n" },
        { type: "terminal", command: "git", args: ["add", RULE_FILE], cwd: worktree },
        ...candidateCi.agent(input),
      ];
    },
    closeoutGate(options) {
      const gate = createCloseoutGate(options);
      return {
        ...gate,
        async decide(input) {
          await calls.decide(input);
          return gate.decide(input);
        },
      };
    },
    remoteExecution(db) {
      const remote = candidateCi.remoteExecution(db);
      return {
        ...remote,
        agentForItem() {
          const run = remote.agentForItem();
          return async (options) => {
            const result = await run(options);
            if (!checksOf(options) || !result.closeoutReport) return result;
            taskId = options.itemId;
            const report = JSON.parse(result.closeoutReport);
            report.rulecheck = { outcome: "clean", findings: [], version: "proof", stderrTail: "" };
            return { ...result, closeoutReport: JSON.stringify(report) };
          };
        },
      };
    },
    async run(proof) {
      const lines: string[] = [];
      const restore = setJournalSink((line) => lines.push(line));
      try {
        await proof.start();
        const inState = (state: string) => async () => (await proof.itemState()) === state;
        if (!visualReview) {
          await proof.waitFor("the pull request waits for CI", inState("merge_queue"));
          proof.github.ci.pending = false;
        }
        await proof.waitFor("Closeout waits for approval", inState("awaiting_input"));
        proof.github.ci.pending = true;
        const question = (await proof.openQuestion())!;
        const ask = await getLinkAsk(proof.store, question.id);
        const [item] = await listWorkItems(proof.store);
        assert(item && ask?.kind === (visualReview ? "screenshots" : "risk"));
        const pawsRoot = process.env.PAWS_HOME!;
        if (mode === "missing") rmSync(sessionCloseoutPath(pawsRoot, taskId));
        const answer = await proof.decide("approve");
        assert.equal(answer, "answered");
        let head = ask.headCommit;
        if (mode === "moved") {
          const tree = runnerCheckout(pawsRoot, taskId);
          await Bun.write(join(tree, RULE_FILE), "Two shelves.\n");
          await gitIdentity(tree);
          await git(["-C", tree, "commit", "-qa", "--amend", "--no-edit"]);
          head = (await git(["-C", tree, "rev-parse", "HEAD"])).trim();
          const mirror = mirrorPath(pawsRoot, "acme", "widgets");
          await git(["--git-dir", mirror, "fetch", "-q", tree, `+HEAD:${candidateRef(taskId)}`]);
          const candidate = { itemId: item.id, sha: head, branch: item.branchName };
          await recordItemCandidate(proof.store, { ...candidate, recordedAt: Date.now() });
          proof.github.ci.pending = false;
        }
        const state = mode === "moved" ? "awaiting_input" : "merge_queue";
        const settled = await proof.waitFor(`Approval reaches ${state}`, inState(state));
        const after = checks
          .slice(1)
          .map(({ report }) => JSON.parse(report).required[0].result.head);
        const fallback = lines.filter((line) => line.includes("no recorded Closeout results at"));
        proof.expect("The approval reaches the expected state", settled, await proof.itemState());
        proof.expect(
          reruns
            ? "The runner checks the current head once"
            : "The runner receives no new checks command",
          Bun.deepEquals(after, reruns ? [head] : []),
          { after, head },
        );
        const decision = calls.decisions.at(-1)?.headSha;
        if (!reruns)
          proof.expect("Closeout decides the approved head", decision === head, decision);
        const line = `${ACME.identifier}: no recorded Closeout results at ${head}, running checks again`;
        proof.expect(
          "Fallback writes one journal line",
          Bun.deepEquals(fallback, reruns ? [line] : []),
          fallback,
        );
        if (mode === "moved") {
          const next = await proof.openQuestion();
          const nextAsk = next && (await getLinkAsk(proof.store, next.id));
          proof.expect(
            "The previous approval is bound to the old head and the new head waits",
            (await getLinkAsk(proof.store, question.id))?.headCommit === ask.headCommit &&
              nextAsk?.headCommit === head &&
              nextAsk.decision === null,
            nextAsk,
          );
        }
      } finally {
        restore();
      }
    },
  };
}
