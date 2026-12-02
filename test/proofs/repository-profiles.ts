import { AgentServiceError } from "../../src/core";
import { getRunProfileSteps, listWorkItems } from "../../src/db";
import { parseRepositoryConfig } from "../../src/repository-config";
import { ACME, ACME_B, type Proof } from "./harness";

const initial = "a".repeat(40);
const updated = "b".repeat(40);
let reads = 0;
let turns = 0;
let commit = initial;

export default {
  covers: ["src/repository-config/**", "src/runner-models/index.ts", "src/loop/orchestrator.ts"],
  summary:
    "Trusted repository profiles survive a retry and unusable profiles produce one thought per role.",
  secondIssue: true,
  config: `[agents.defaults.implementer]
agent = "claude"
[agents.defaults.reviewer]
agent = "codex"
`,
  readRepositoryConfig: async () => {
    reads++;
    const model = commit === initial ? "gpt-6.2-sol" : "missing";
    const reviewer = commit === initial ? "claude" : "grok";
    return {
      ...parseRepositoryConfig(`version: 1
agents:
  implementer: { agent: codex, model: ${model}, effort: high, fast: false }
  reviewer: { agent: ${reviewer}, model: opus, effort: high }
`),
      mainCommit: commit,
    };
  },
  repositoryProfile: async (_itemId, _role, profile) => {
    if (profile.agent === "grok") return "no usable agent account";
    if (profile.model === "missing")
      return "the model is missing from eligible runners' probed catalogs";
    return profile;
  },
  agent(input) {
    if (input.purpose !== "implement") return [];
    turns++;
    commit = updated;
    throw new AgentServiceError("Overloaded");
  },
  async run(proof) {
    const snapshot = async (issueId: string) => {
      const item = (await listWorkItems(proof.store)).find((row) => row.linearIssueId === issueId);
      return (await proof.store.run((q) => getRunProfileSteps(q, item!.currentRunId!))) as Record<
        string,
        unknown
      > | null;
    };
    await proof.delegate();
    await proof.waitFor("first issue retries", () => turns === 2);
    const first = await snapshot(ACME.issueId);
    proof.expect(
      "both roles use the first main commit after the retry, with one read",
      reads === 1 &&
        Bun.deepEquals(first?.profiles, {
          implementer: { agent: "codex", model: "gpt-6.2-sol", effort: "high", fast: false },
          reviewer: { agent: "claude", model: "opus", effort: "high" },
        }) &&
        Bun.deepEquals(first?.sources, { implementer: "repository", reviewer: "repository" }) &&
        first?.mainCommit === initial &&
        proof.launches.filter((launch) => launch.profile?.model === "gpt-6.2-sol").length === 2,
      { reads, first },
    );
    await proof.delegate(ACME_B);
    const thoughts = () =>
      proof.linear.progress.filter(
        ({ kind, body }) => kind === "thought" && body.startsWith("`.agents/paws.yaml` asks for "),
      );
    await proof.waitFor(
      "second issue starts and reports both fallbacks",
      () => turns >= 3 && thoughts().length === 2,
    );
    const second = await snapshot(ACME_B.issueId);
    proof.expect(
      "the second issue reads the updated file, uses both workspace defaults and explains why",
      Bun.deepEquals(second?.profiles, {
        implementer: { agent: "claude", model: null },
        reviewer: { agent: "codex", model: null },
      }) &&
        Bun.deepEquals(second?.sources, { implementer: "workspace", reviewer: "workspace" }) &&
        second?.mainCommit === updated &&
        thoughts().some(({ body }) =>
          body.includes("implementer codex missing high; the model is missing"),
        ) &&
        thoughts().some(({ body }) =>
          body.includes("reviewer grok opus high; no usable agent account"),
        ),
      { second, thoughts: thoughts() },
    );
  },
} satisfies Proof;
