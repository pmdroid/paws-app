import { git, runAgent } from "../../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../../src/closeout-spec";
import { cloneRunnerPg } from "../e2e-harness";
import candidateCi from "./candidate-ci-shards";
import { ACME, ACME_B, type Proof } from "./harness";

const checks: { item: string; command: boolean; atBase: boolean; mode?: string }[] = [];

export default {
  covers: ["src/loop/orchestrator.ts", "src/loop/incomplete-report.ts"],
  summary:
    "An empty checks command report asks about an unchanged head and asks for a Closeout retry on a changed head.",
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
    const questionForUnchangedHead = () =>
      proof.linear.questions.find(({ sessionId }) => sessionId === ACME.sessionId);
    const asked = await proof.waitFor(
      "Paws asks the team about the unchanged head",
      async () =>
        (await proof.itemState(ACME)) === "awaiting_input" && !!questionForUnchangedHead(),
    );
    const question = questionForUnchangedHead();
    const branch = await proof.itemBranch();
    const [unchangedCheck] = checks;
    proof.expect(
      "The command runs once and Paws asks the usual question without an agent check turn",
      asked &&
        checks.length === 1 &&
        unchangedCheck !== undefined &&
        unchangedCheck.item.startsWith(ACME.identifier) &&
        unchangedCheck.command &&
        unchangedCheck.atBase &&
        unchangedCheck.mode === "enforce" &&
        question?.body.split("\n\n")[0] ===
          `Branch \`${branch}\` has no commits ahead of main, so there is no pull request to open. Complete without a pull request, or send back to the agent?` &&
        JSON.stringify(question.options) ===
          JSON.stringify(["Complete without a pull request", "Send back to the agent"]) &&
        proof.github.opened.length === 0,
      { question, checks: [...checks] },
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
