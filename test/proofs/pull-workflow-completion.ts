import {
  fakeMergeReadiness,
  fakeWorkflowCheck,
  fakeWorkflowReads,
} from "../../packages/plugin-github/src/github";
import mainMoved from "./main-moved";
import type { Proof } from "./harness";

export default {
  covers: ["packages/plugin-github/src/github/readiness.ts"],
  summary: "A successful required job waits for the full pull request workflow before Paws merges.",
  agent: mainMoved.agent,
  async run(proof) {
    const name = "ci";
    const path = ".github/workflows/ci.yml";
    const run = { path, status: "in_progress", conclusion: null as string | null };
    const client = proof.github.client;
    const request = client.request.bind(client);
    proof.github.ci.required = [name];
    let workflowRead = false;
    client.request = async (input) => {
      const workflow = fakeWorkflowReads(input, {
        files: { [path]: "on: [push, pull_request]" },
        runs: [run],
      });
      if (workflow && input.path.includes("/actions/runs?")) {
        workflowRead = true;
        return workflow;
      }
      if (workflow && input.path.includes(path)) return workflow;
      const response = await request(input);
      if (input.path === "/graphql") {
        const body = response.body as ReturnType<typeof fakeMergeReadiness>;
        const rollup = body?.data?.repository?.object?.statusCheckRollup;
        if (rollup)
          rollup.contexts.nodes = ["push", "pull_request"].map((event) =>
            fakeWorkflowCheck(name, event, "SUCCESS"),
          );
      }
      return response;
    };
    await proof.delegate();
    const waiting = await proof.waitFor(
      "the merge lane checks the running workflow",
      () => workflowRead,
    );
    proof.expect(
      "the item stays queued with no squash",
      waiting &&
        (await proof.itemState()) === "merge_queue" &&
        !proof.github.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge")),
    );
    run.status = "completed";
    run.conclusion = "success";
    proof.github.ci.pending = true;
    proof.expect(
      "workflow completion allows the squash",
      await proof.waitFor("the item merges", async () => (await proof.itemState()) === "merged"),
    );
  },
} satisfies Proof;
