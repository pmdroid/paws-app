import { join } from "node:path";
import {
  enqueueOutbox,
  getLinkAsk,
  latestCandidateRisk,
  listWorkItemsByStates,
  listWorkspaceAudit,
  putWorkspaceUser,
  syncWorkspaceMember,
} from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { ACME, type Proof } from "./harness";

const POLICY = ".agents/closeout.yaml";

export default {
  covers: [
    "src/core/risk.ts",
    "src/loop/candidate-risk.ts",
    "src/loop/linear-link-ask.ts",
    "src/loop/dispatch.ts",
    "src/db/outbox.ts",
  ],
  summary:
    "A change to the Closeout policy alone records high risk and waits for an authorized approval in Linear.",
  delegatePayload: { organizationId: "org", agentSession: { creatorId: "acme-user" } },
  publicUrl: "https://paws.example.test",
  agent: (input) =>
    input.purpose === "implement"
      ? [
          {
            type: "fs_write",
            path: join(input.worktree, POLICY),
            content: 'specVersion: "0.1"\nitems: []\n',
          },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-qam", "Update the Closeout policy"],
            cwd: input.worktree,
          },
        ]
      : [],
  async run(proof) {
    for (const id of ["acme-user", "other-user"]) {
      await putWorkspaceUser(proof.store, {
        id,
        linearUserId: id,
        name: id,
        email: `${id}@example.test`,
      });
    }
    await proof.delegate();
    const waiting = await proof.waitFor(
      "the published candidate waits for approval",
      async () =>
        (await proof.itemState()) === "awaiting_input" && proof.github.opened.length === 1,
    );
    const [item] = await listWorkItemsByStates(proof.store, ["awaiting_input"]);
    const risk = item && (await latestCandidateRisk(proof.store, item.id));
    proof.expect("Only the policy is high-risk", Bun.deepEquals(risk?.paths, [POLICY]), risk);
    const mergeRequested = proof.github.calls.some(
      (call) => call.method === "PUT" && call.path.endsWith("/merge"),
    );
    proof.expect("Approval blocks the merge request", waiting && !mergeRequested);
    const question = await findOpenQuestion(proof.store, ACME.sessionId);
    if (!question || !risk) throw new Error("Missing risk ask");
    const approval = `Approve ${risk.head.slice(0, 7)}`;
    const options = [approval, "Request changes", "Stop"].map((label) => ({ label, value: label }));
    await proof.flushLinear();
    proof.expect(
      "Linear shows all three risk options with identical labels and values",
      proof.linear.elicitationInputs.some(
        (input) =>
          input["signal"] === "select" && Bun.deepEquals(input["signalMetadata"], { options }),
      ),
      proof.linear.elicitationInputs,
    );
    for (const userId of ["acme-user", "other-user"]) {
      await syncWorkspaceMember(proof.store, {
        workspaceId: "workspace",
        userId,
        active: true,
        role: "member",
        teamIds: ["team"],
        now: Date.now(),
      });
    }
    await proof.answerInLinear(approval, ACME, "other-user");
    const body = "PR ready while approval is pending.";
    await enqueueOutbox(proof.store, {
      target: "linear",
      op: "activity",
      orderingKey: ACME.sessionId,
      delivery: "ordered",
      idempotencyKey: `pull-request-ready:${question.itemId}:proof`,
      payload: { sessionId: ACME.sessionId, itemId: question.itemId, kind: "response", body },
    });
    await proof.flushLinear();
    const audit = await listWorkspaceAudit(proof.store, "workspace", Date.now() + 1);
    proof.expect(
      "An unauthorized approval is refused and audited",
      (await getLinkAsk(proof.store, question.id))?.closedAt === null &&
        audit.entries.some(
          (row) => row.action === "decision.refused" && row.actorId === "other-user",
        ),
    );
    const ready = () => proof.linear.progress.filter((entry) => entry.body === body);
    proof.expect(
      "Neither the refusal nor PR-ready hides the risk options",
      ready().length === 0 &&
        !proof.linear.progress.some((entry) =>
          entry.body.includes("Only the person who delegated"),
        ),
      [...proof.linear.progress],
    );
    await proof.answerInLinear(`  ${approval}  `);
    await proof.flushLinear();
    proof.expect(
      "The deferred PR-ready response posts once after approval",
      ready().length === 1,
      ready(),
    );
    const decided = await getLinkAsk(proof.store, question.id);
    proof.expect(
      "The delegator approves exactly the waiting head",
      decided?.decision === "approve" &&
        decided.headCommit === risk.head &&
        decided.decidedBy === "acme-user",
      decided,
    );
    proof.expect(
      "The approved candidate merges",
      await proof.waitFor(
        "the approved candidate to merge",
        async () => (await proof.itemState()) === "merged",
      ),
    );
  },
} satisfies Proof;
