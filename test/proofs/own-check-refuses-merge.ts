import type { fakeMergeReadiness } from "../../packages/plugin-github/src/github";
import { FakeClock } from "../../src/core";
import type { Proof } from "./harness";
import noCi from "./no-ci";
import { OWN_BINDING, ownRow } from "./own-check-not-ci";

const clock = new FakeClock(Date.now() + 60_000);

export default {
  covers: [
    "packages/plugin-github/src/github/readiness.ts",
    "packages/plugin-github/src/host/github-state.ts",
    "src/merge/advance.ts",
  ],
  summary:
    "GitHub refuses the merge because it requires the running Paws row. Paws asks a person instead of waiting for its own row as CI, and Retry merge merges.",
  clock,
  githubApp: OWN_BINDING,
  agent: noCi.agent,
  async run(proof) {
    const client = proof.github.client;
    const request = client.request.bind(client);
    proof.github.ci.required = ["ci", "Paws"];
    let refused = 0;
    let result: string | null = null;
    client.request = async (input) => {
      if (!result && input.method === "PUT" && input.path.endsWith("/merge")) {
        refused += 1;
        const message = 'Required status check "Paws" is in progress.';
        return { status: 405, body: { message } };
      }
      const response = await request(input);
      if (input.path !== "/graphql") return response;
      const body = response.body as ReturnType<typeof fakeMergeReadiness>;
      body?.data?.repository?.object?.statusCheckRollup?.contexts.nodes.push(ownRow(result));
      return response;
    };
    await proof.start();
    await proof.waitFor(
      "Paws asks after GitHub refused the merge",
      async () => (await proof.itemState()) === "awaiting_input",
    );
    const question = await proof.openQuestion();
    proof.expect(
      "one refused merge asks a person instead of waiting for CI",
      refused === 1 && question?.options.includes("Retry merge") === true,
      { refused, state: await proof.itemState(), question },
    );
    if (!question) return;
    result = "SUCCESS";
    await proof.answer("Retry merge");
    const merged = await proof.waitFor(
      "the item is merged",
      async () => (await proof.itemState()) === "merged",
    );
    proof.expect("Retry merge merges once the row is green", merged, await proof.transitions());
  },
} satisfies Proof;
