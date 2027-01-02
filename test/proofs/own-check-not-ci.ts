import type { fakeMergeReadiness } from "../../packages/plugin-github/src/github";
import noCi from "./no-ci";
import type { Proof } from "./harness";

const OWN_APP = 7;

// Why: Paws' own binding holds no App ID. Only the sign-in names the App.
export const OWN_BINDING: Proof["githubApp"] = {
  appId: "",
  installationId: "",
  privateKeyPem: "",
  tokenProvider: {
    mode: "app",
    tokenFor: async () => "proof-fake-token",
    signIn: async () => ({
      token: "proof-fake-token",
      expiresAt: Date.now() + 60 * 60_000,
      appId: String(OWN_APP),
    }),
  },
};

export const ownRow = (conclusion: string | null) => ({
  name: "Paws",
  status: conclusion ? "COMPLETED" : "IN_PROGRESS",
  conclusion,
  checkSuite: { app: { slug: "paws", databaseId: OWN_APP } },
});

export default {
  covers: ["packages/plugin-github/src/github/readiness.ts"],
  summary:
    "A running Paws row that GitHub requires doesn't hold up a repository with no other check.",
  noCi: true,
  githubApp: OWN_BINDING,
  agent: noCi.agent,
  async run(proof) {
    const client = proof.github.client;
    const request = client.request.bind(client);
    proof.github.ci.required = ["Paws"];
    let shown = 0;
    client.request = async (input) => {
      const response = await request(input);
      if (input.path !== "/graphql") return response;
      const body = response.body as ReturnType<typeof fakeMergeReadiness>;
      const rollup = body?.data?.repository?.object?.statusCheckRollup;
      if (rollup) {
        shown += 1;
        rollup.contexts.nodes = [ownRow(null)];
      }
      return response;
    };
    await noCi.run(proof);
    proof.expect("GitHub showed the running Paws row", shown > 0, { shown });
  },
} satisfies Proof;
