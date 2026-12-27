import { FakeClock, JOB_KIND, systemClock } from "../../src/core";
import {
  fixRounds,
  JobLoop,
  listCiReruns,
  listItemCiRunsSteps,
  listJobs,
  listWorkItems,
} from "../../src/db";
import { createFakeCiRuns, fakeMergeReadiness } from "../../packages/plugin-github/src/github";
import { acceptGitHubDelivery, itemCiJob } from "../../src/loop";
import { gitHubHost } from "../ci-host";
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

export async function startWithFailedCi(
  proof: ProofContext,
  steps?: { name: string; conclusion: string }[],
) {
  const { github } = proof;
  const request = github.client.request.bind(github.client);
  const action = {
    databaseId: 1,
    checkSuite: { app: { slug: "github-actions" } },
    detailsUrl: "https://github.com/acme/widgets/actions/runs/42/job/1",
  };
  let reruns = 0;
  let jobHead = "";
  github.client.request = async (call) => {
    const head = (call.body as { variables?: { head?: string } } | undefined)?.variables?.head;
    if (head) jobHead = head;
    if (steps && call.path.includes("/actions/runs/42/jobs?")) {
      const job = { head_sha: jobHead, status: "completed", conclusion: "failure", steps };
      return { status: 200, body: { total_count: 1, jobs: [job] } };
    }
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
  await proof.start();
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
  covers: ["src/loop/{orchestrator,item-ci}.ts", "src/merge/ci-rerun.ts", "src/db/ci-reruns.ts"],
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
        (await proof.questions()).length === 0,
      { records, transitions, tools, questions: await proof.questions() },
    );
    const repository = { full_name: "acme/widgets" };
    const check = {
      id: 17,
      head_sha: item!.acceptedHead!,
      head_branch: proof.github.opened[0]!.head,
    };
    const run = {
      ...check,
      id: 42,
      check_suite_id: check.id,
      head_repository: repository,
      event: "pull_request",
      run_attempt: 2,
      status: "in_progress",
      conclusion: null,
      updated_at: new Date().toISOString(),
    };
    const actions = createFakeCiRuns([run]);
    const release = Promise.withResolvers<void>();
    const ciJobs = new JobLoop(proof.store, systemClock);
    ciJobs.register(
      JOB_KIND.ciHistory,
      itemCiJob(proof.store, () =>
        gitHubHost({
          appId: "",
          installationId: "",
          privateKeyPem: "",
          tokenProvider: { mode: "token", tokenFor: async () => "proof-fake-token" },
          client: {
            async request(call) {
              await release.promise;
              return actions.respond(call) ?? { status: 404, body: {} };
            },
          },
        }),
      ),
    );
    const readCi = () => proof.store.run((q) => listItemCiRunsSteps(q, [item!.id]));
    const accepted = await acceptGitHubDelivery(
      proof.store,
      {
        deliveryId: "agent-rerun-started",
        event: "check_suite",
        payload: JSON.stringify({ action: "requested", repository, check_suite: check }),
      },
      Date.now(),
    );
    const ciRead = (await listJobs(proof.store)).filter(
      (job) => job.queue === JOB_KIND.ciHistory && job.status === "pending",
    );
    proof.expect(
      "the webhook commits a CI history job and returns before Actions is read",
      accepted && ciRead.length === 1 && (await readCi()).length === 0,
      ciRead.map((job) => job.payload),
    );
    const read = ciJobs.tick([JOB_KIND.ciHistory]);
    release.resolve();
    await read;
    const runs = await readCi();
    proof.expect("the Actions response records the rerun", runs[0]?.attempt === 2, runs);
    await failRerun(proof, "agent-rerun-failed");
    const asked = await proof.waitFor(
      "the rerun fails and Paws reaches the CI fix limit",
      async () =>
        (await proof.itemState()) === "awaiting_input" && (await proof.questions()).length > 0,
    );
    proof.expect(
      "the rerun-only turn used the single fix round",
      asked &&
        (await fixRounds(proof.store, item!.id)) === 1 &&
        proof.launches.length === 2 &&
        (await proof.questions())[0]!.body.includes("used all 1 fix round"),
      await proof.questions(),
    );
  },
} satisfies Proof;
