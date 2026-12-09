import { FakeClock, JOB_KIND } from "../../src/core";
import { fixRounds, listCiReruns, listJobs, listWorkItems } from "../../src/db";
import { fakeMergeReadiness } from "../../src/github";
import { acceptGitHubDelivery } from "../../src/loop";
import close from "./unchanged-pull-close";
import type { Proof, ProofContext } from "./harness";

const clock = new FakeClock(Date.now() + 60_000);

export async function waitingForCi(proof: ProofContext) {
  return (await listJobs(proof.store)).some(
    (job) => job.queue === JOB_KIND.merge && job.status === "pending" && job.runAt > Date.now(),
  );
}

export async function failRerun(proof: ProofContext, deliveryId: string) {
  clock.advance(60_000);
  proof.github.ci.pending = false;
  await acceptGitHubDelivery(
    proof.store,
    {
      deliveryId,
      event: "check_suite",
      payload: JSON.stringify({
        action: "completed",
        check_suite: { head_branch: proof.github.opened[0]!.head },
      }),
    },
    Date.now(),
  );
}

export async function startWithFailedCi(proof: ProofContext) {
  const { github } = proof;
  const request = github.client.request.bind(github.client);
  const action = {
    databaseId: 1,
    checkSuite: { app: { slug: "github-actions" } },
    detailsUrl: "https://github.com/acme/widgets/actions/runs/42/job/1",
  };
  let reruns = 0;
  github.client.request = async (call) => {
    if (call.path.includes("/check-runs?"))
      return {
        status: 200,
        body: {
          check_runs: [
            {
              name: "acme failure",
              status: "completed",
              conclusion: "failure",
              app: action.checkSuite.app,
              html_url: action.detailsUrl,
            },
          ],
        },
      };
    if (call.path.endsWith("/actions/runs/42/rerun-failed-jobs")) {
      reruns++;
      github.ci.pending = true;
      return { status: 201, body: {} };
    }
    const result = await request(call);
    if (call.path === "/graphql") {
      const body = result.body as ReturnType<typeof fakeMergeReadiness>;
      const failed = body.data?.repository.object?.statusCheckRollup.contexts.nodes.at(-1);
      if (failed?.name === "acme failure") Object.assign(failed, action);
    }
    return result;
  };
  github.ci.failed = true;
  await proof.delegate();
  if (!(await proof.waitFor("the pull request waits on its initial CI", () => waitingForCi(proof))))
    throw new Error("The pull request did not wait for initial CI");
  clock.advance(60_000);
  github.ci.pending = false;
  if (
    !(await proof.waitFor(
      "the merge lane waits for its automatic rerun",
      async () => reruns === 1 && (await waitingForCi(proof)),
    ))
  )
    throw new Error("The merge lane did not wait for the automatic rerun");
  await failRerun(proof, "automatic-rerun-failed");
  return () => reruns;
}

const rerunTool = {
  type: "host_tool",
  name: "rerun_ci",
  arguments: { reason: "The Acme job failed outside the changed widget count." },
} as const;

export default {
  covers: ["src/loop/orchestrator.ts", "src/merge/ci-rerun.ts", "src/db/ci-reruns.ts"],
  summary:
    "An agent reruns CI after the automatic rerun fails. With the accepted head unchanged, the merge lane waits for CI and the turn uses the last fix round.",
  ciPending: true,
  clock,
  env: { PAWS_DEFAULT_CI_FIX_ATTEMPTS: "1" },
  config: "[merge]\nci_fix_attempts = 5\n",
  policy: `specVersion: "0.1"
retry:
  fix_rounds_per_item: 1
items:
  - id: lint
    ci: "acme failure"
    kind: command
    gate: beforePR
    exec: ["true"]
    timeoutSeconds: 10
`,
  agent(input) {
    const steps = close.agent(input);
    return steps[0]?.type === "update" ? [rerunTool, rerunTool, ...steps] : steps;
  },
  async run(proof) {
    const reruns = await startWithFailedCi(proof);
    const queued = await proof.waitFor(
      "the agent reruns CI and returns to the merge queue",
      async () =>
        reruns() === 2 &&
        (await proof.itemState()) === "merge_queue" &&
        (await waitingForCi(proof)),
    );
    const [item] = await listWorkItems(proof.store);
    const records = await listCiReruns(proof.store, item!.id);
    const transitions = await proof.transitions();
    const tools = proof.toolResults(proof.launches[1]!);
    proof.expect(
      "the same accepted head goes to CI without another verification or question",
      queued &&
        records.length === 2 &&
        records.every((record) => record.head === item!.acceptedHead) &&
        records.some((record) => record.source === "automatic") &&
        records.some((record) => record.source === "agent") &&
        tools.some((tool) => tool.text?.includes("Re-running the failed jobs")) &&
        tools.some((tool) => tool.text?.includes("CI was already re-run")) &&
        transitions.at(-1)?.event === "closeout_accepted" &&
        transitions.at(-1)?.from === "running" &&
        transitions.filter((row) => row.to === "verifying").length === 1 &&
        proof.linear.questions.length === 0,
      { records, transitions, tools, questions: proof.linear.questions },
    );
    await failRerun(proof, "agent-rerun-failed");
    const asked = await proof.waitFor(
      "the rerun fails and Paws reaches the CI fix limit",
      async () =>
        (await proof.itemState()) === "awaiting_input" && proof.linear.questions.length > 0,
    );
    proof.expect(
      "the rerun-only turn used the single fix round",
      asked &&
        (await fixRounds(proof.store, item!.id)) === 1 &&
        proof.launches.length === 2 &&
        proof.linear.questions[0]!.body.includes("used all 1 fix round"),
      proof.linear.questions,
    );
  },
} satisfies Proof;
