import { git, runAgent } from "../../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../../src/closeout-spec";
import { cloneRunnerPg } from "../e2e-harness";
import candidateCi from "./candidate-ci-shards";
import { ACME, ACME_B, type Proof } from "./harness";

const checks: { item: string; command: boolean; atBase: boolean; mode?: string }[] = [];

export default {
  covers: ["src/loop/orchestrator.ts", "src/loop/incomplete-report.ts"],
  summary:
    "An empty checks command report completes an unchanged head without asking and asks for a Closeout retry on a changed head.",
  secondIssue: true,
  files: {
    ".agents/paws.yaml": "version: 1\nrulecheck: { mode: enforce }\n",
    ".rulecheck/rules/test.rule.ts": "export {};\n",
  },
  agent: (input) => (input.itemId.startsWith(ACME_B.identifier) ? candidateCi.agent(input) : []),
  remoteExecution: (db) => ({
    agentForSession: () => runAgent,
    agentForItem: () =>
      cloneRunnerPg(
        { owner: "acme", repo: "widgets" },
        async (options) => {
          if (options.checkpoint !== false) {
            const result = await runAgent(options);
            return { ...result, closeoutReport: undefined };
          }
          const head = (await git(["-C", options.worktreePath, "rev-parse", "HEAD"])).trim();
          const command = Boolean(options.checksCommand);
          const atBase = head === options.mainSha;
          checks.push({
            item: options.itemId,
            command,
            atBase,
            mode: options.checksCommand?.rulecheckMode,
          });
          const clean = { outcome: "clean", findings: [], version: "0.2.1", stderrTail: "" };
          let closeoutReport = JSON.stringify({ required: [], pending: [] });
          if (checks.filter((check) => check.item === options.itemId).length === 2) {
            const session = createCloseoutSession(options.worktreePath, {
              policy: async () => workspacePolicyFiles(options.worktreePath),
            });
            await session.runRemaining();
            closeoutReport = await session.report();
          }
          if (!atBase)
            closeoutReport = JSON.stringify({ ...JSON.parse(closeoutReport), rulecheck: clean });
          return {
            role: options.role,
            stopReason: "end_turn",
            authRequired: false,
            agentExited: true,
            cancelled: false,
            timedOut: false,
            closeoutReport,
          };
        },
        db,
      ),
  }),
  async run(proof) {
    await proof.delegate();
    const completed = await proof.waitFor(
      "Paws completes the unchanged head without asking",
      async () => (await proof.itemState(ACME)) === "completed",
    );
    const [unchangedCheck] = checks;
    const transitions = await proof.transitions();
    proof.expect(
      "The command runs once and the item completes with no question and no pull request",
      completed &&
        checks.length === 1 &&
        unchangedCheck !== undefined &&
        unchangedCheck.item.startsWith(ACME.identifier) &&
        unchangedCheck.command &&
        unchangedCheck.atBase &&
        unchangedCheck.mode === "enforce" &&
        !proof.linear.questions.some(({ sessionId }) => sessionId === ACME.sessionId) &&
        transitions.at(-1)?.event === "answer_completed" &&
        transitions.at(-1)?.from === "verifying" &&
        proof.linear.issueStateTypes.get(ACME.issueId) === "completed" &&
        proof.github.opened.length === 0,
      { checks: [...checks], transitions },
    );

    await proof.delegate(ACME_B);
    const blocked = await proof.waitFor(
      "Paws asks how to proceed after the changed head gets an empty report",
      async () => (await proof.itemState(ACME_B)) === "awaiting_input",
    );
    const changedChecks = () => checks.filter(({ item }) => item.startsWith(ACME_B.identifier));
    const retry = proof.linear.questions.find(({ sessionId }) => sessionId === ACME_B.sessionId);
    proof.expect(
      "The changed head has no check result and Paws offers a Closeout retry",
      blocked &&
        changedChecks().length === 1 &&
        changedChecks().every(({ command, atBase }) => command && !atBase) &&
        retry?.body.includes("the runner's Closeout listed no checks") === true &&
        retry.options?.includes("Retry Closeout") === true &&
        proof.github.opened.length === 0,
      { checks: changedChecks(), retry },
    );

    await proof.answerInLinear("Retry Closeout", ACME_B);
    proof.expect(
      "Retry Closeout runs another checks command and publishes the changed head",
      (await proof.waitFor(
        "Paws opens the pull request",
        () => proof.github.opened.length === 1,
      )) &&
        changedChecks().length === 2 &&
        changedChecks().every(({ command, atBase }) => command && !atBase),
      { checks: changedChecks(), state: await proof.itemState(ACME_B) },
    );
  },
} satisfies Proof;
