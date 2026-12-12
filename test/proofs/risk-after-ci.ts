import {
  latestCandidateRisk,
  listWorkItemsByStates,
  putWorkspaceUser,
  syncWorkspaceMember,
} from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { ACME, type Proof } from "./harness";
import builtInRisk from "./built-in-risk-paths";

export default {
  covers: ["src/merge/advance.ts", "src/merge/mergeable.ts", "src/merge/step.ts"],
  summary:
    "A high-risk pull request with red CI goes back to the agent first, and Paws asks for risk approval only once CI is green.",
  delegatePayload: builtInRisk.delegatePayload,
  publicUrl: builtInRisk.publicUrl,
  agent: builtInRisk.agent,
  async run(proof) {
    await putWorkspaceUser(proof.store, {
      id: "acme-user",
      linearUserId: "acme-user",
      name: "acme-user",
      email: "acme-user@example.test",
    });
    proof.github.ci.failed = true;
    await proof.delegate();
    const fixing = await proof.waitFor("a CI fix turn starts", () => proof.launches.length > 1);
    proof.expect(
      "Red CI starts a fix turn before anyone is asked",
      fixing &&
        proof.launches.length === 2 &&
        (await findOpenQuestion(proof.store, ACME.sessionId)) === null &&
        !proof.github.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge")),
      proof.launches.map((launch) => launch.purpose),
    );
    proof.github.ci.failed = false;
    const waiting = await proof.waitFor(
      "the green candidate waits for approval",
      async () => (await proof.itemState()) === "awaiting_input",
      120_000,
    );
    const [item] = await listWorkItemsByStates(proof.store, ["awaiting_input"]);
    const risk = item && (await latestCandidateRisk(proof.store, item.id));
    const question = await findOpenQuestion(proof.store, ACME.sessionId);
    proof.expect(
      "Green CI asks for risk approval once, after the fix",
      waiting && risk !== undefined && question !== null && proof.launches.length === 2,
      { risk, launches: proof.launches.map((launch) => launch.purpose) },
    );
    if (!risk) throw new Error("Missing risk ask");
    await syncWorkspaceMember(proof.store, {
      workspaceId: "workspace",
      userId: "acme-user",
      active: true,
      role: "member",
      teamIds: ["team"],
      now: Date.now(),
    });
    await proof.answerInLinear(`Approve ${risk.head.slice(0, 7)}`);
    proof.expect(
      "The approved candidate merges",
      await proof.waitFor(
        "the approved candidate to merge",
        async () => (await proof.itemState()) === "merged",
      ),
    );
  },
} satisfies Proof;
