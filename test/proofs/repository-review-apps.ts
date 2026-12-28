import { agentsYaml } from "../fixture-agents";
import { JOB_KIND } from "../../src/core";
import { listJobs } from "../../src/db";
import { acceptGitHubDelivery } from "../../src/loop";
import { parseRepositoryConfig } from "../../src/repository-config";
import { reviewer } from "../linked-reviewers";
import { ACME, type Proof } from "./harness";
import mainMoved from "./main-moved";

export default {
  ...mainMoved,
  covers: ["src/loop/orchestrator.ts", "src/loop/review-checks.ts"],
  summary: "Paws waits for a configured review app before handing a human comment to the agent.",
  mergeQueue: true,
  config: "[merge]\ncomment_quiet_seconds = 0\ncomment_max_wait_seconds = 0\n",
  readRepositoryConfig: async () =>
    parseRepositoryConfig(`${agentsYaml()}merge:\n  review_apps: [Acme-Review]\n`),
  async run(proof) {
    const fake = proof.github.client.request.bind(proof.github.client);
    proof.github.client.request = (request) => {
      if (request.method === "POST" && request.path.endsWith("/reactions"))
        return Promise.resolve({ status: 201, body: { id: 1 } });
      if (request.path.includes("/check-runs?"))
        return Promise.resolve({
          status: 200,
          body: {
            total_count: 1,
            check_runs: [
              { name: "Acme review", status: "in_progress", app: { slug: "acme-review" } },
            ],
          },
        });
      if (request.path.includes("/check-suites?"))
        return Promise.resolve({ status: 200, body: { check_suites: [] } });
      return fake(request);
    };
    await proof.start();
    const opened = await proof.waitFor(
      "Paws opens the pull request",
      () => proof.github.opened.length === 1,
    );
    if (!opened) {
      proof.expect("Paws opened the pull request", false, await proof.itemState());
      return;
    }
    await proof.linkReviewers(["human"]);
    await acceptGitHubDelivery(
      proof.store,
      {
        deliveryId: "human-comment",
        event: "issue_comment",
        payload: JSON.stringify({
          action: "created",
          repository: { owner: { login: "acme" }, name: "widgets", full_name: ACME.repository },
          issue: { number: 1, pull_request: {} },
          comment: {
            id: 21,
            user: reviewer("human"),
            body: "Please describe the units.",
          },
        }),
      },
      Date.now(),
      {
        appId: async () => null,
        appLogin: () => null,
        ignoredComments: () => ({ bots: [], markers: [] }),
        repositoryPermission: async () => "write",
        commentWait: async () => ({ quietMs: 0, maxMs: 0 }),
      },
    );
    const waiting = await proof.waitFor("feedback waits for the configured app", async () =>
      (await listJobs(proof.store)).some(
        (job) =>
          job.queue === JOB_KIND.pullComments &&
          (job.payload as { reviewChecks?: { names?: string[] } }).reviewChecks?.names?.includes(
            "Acme review",
          ),
      ),
    );
    proof.expect(
      "The pending review app holds the feedback turn",
      waiting && proof.launches.length === 1,
    );
  },
} satisfies Proof;
