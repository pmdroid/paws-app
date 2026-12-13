import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { candidateRef, git, mirrorPath } from "../../../src/acp";
import {
  createCloseoutGate,
  createFakeCloseoutGate,
  sessionCloseoutPath,
} from "../../../src/closeout";
import { getLinkAsk, listWorkItems, putWorkspaceUser, recordItemCandidate } from "../../../src/db";
import { setJournalSink } from "../../../src/journal";
import { findOpenQuestion } from "../../../src/questions";
import { parseRepositoryConfig } from "../../../src/repository-config";
import { gitIdentity } from "../../e2e-harness";
import { runnerCheckout } from "../../helpers";
import candidateCi, { checks } from "../candidate-ci-shards";
import { ACME, type Proof } from "../harness";
import visual from "../linear-visual-evidence";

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
    publicUrl: visual.publicUrl,
    delegatePayload: visual.delegatePayload,
    evidenceUploads: visualReview ? visual.evidenceUploads : undefined,
    files: { ".gitignore": "*.png\n", ".rulecheck/rules/proof.yaml": "proof\n" },
    readRepositoryConfig: async () =>
      parseRepositoryConfig(
        `version: 1\ncloseout: { test: runner }\n${visualReview ? "" : "merge: { high_risk_paths: [widgets.txt] }\n"}`,
      ),
    policy: `specVersion: "0.1"
items:
  - { id: test, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 10 }
${visualReview ? "  - { id: visual-review, kind: evidence, gate: beforePR, media: [image], minimum: 1, approval: human }\n" : ""}`,
    agent(input) {
      return visualReview && input.purpose === "implement"
        ? visual
            .agent({ ...input, worktree: runnerCheckout(process.env.PAWS_HOME!, input.itemId) })
            .slice(0, 2)
        : candidateCi.agent(input);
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
            if (!options.checksCommand || !result.closeoutReport) return result;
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
        await putWorkspaceUser(proof.store, {
          id: "acme-user",
          linearUserId: "acme-user",
          name: "Reviewer",
          email: "reviewer@example.test",
        });
        await proof.delegate();
        const inState = (state: string) => async () => (await proof.itemState()) === state;
        if (!visualReview) {
          await proof.waitFor("the pull request waits for CI", inState("merge_queue"));
          proof.github.ci.pending = false;
        }
        await proof.waitFor("Closeout waits for approval", inState("awaiting_input"));
        proof.github.ci.pending = true;
        const question = (await findOpenQuestion(proof.store, ACME.sessionId))!;
        const ask = await getLinkAsk(proof.store, question.id);
        const [item] = await listWorkItems(proof.store);
        assert(item && ask?.kind === (visualReview ? "screenshots" : "risk"));
        const pawsRoot = process.env.PAWS_HOME!;
        if (mode === "missing") rmSync(sessionCloseoutPath(pawsRoot, taskId));
        const answer = await proof.decideLinkAsk({
          questionId: question.id,
          decision: "approve",
          actor: { workspaceId: "workspace", userId: "acme-user", name: "Reviewer" },
          answeredBy: "acme-user",
          note: null,
        });
        assert.equal(answer, "answered");
        let head = ask.headCommit;
        if (mode === "moved") {
          const tree = runnerCheckout(pawsRoot, taskId);
          await Bun.write(`${tree}/widgets.txt`, "13\n");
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
          const next = await findOpenQuestion(proof.store, ACME.sessionId);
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
