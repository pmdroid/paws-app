import { writeAgentSettings } from "../fixture-agent-defaults";
import { AgentServiceError } from "../../src/core";
import { getRunProfileSteps, listWorkItems, syncSteps } from "../../src/db";
import { setJournalSink } from "../../src/journal";
import { parseRepositoryConfig } from "../../src/repository-config";
import { seed } from "../pglite-fixtures";
import { workspaceWithRunners } from "../runner-slot-fixture";
import { ACME, ACME_B, type Proof } from "./harness";

const initial = "a".repeat(40);
const updated = "b".repeat(40);
let reads = 0;
let turns = 0;
let commit = initial;
let availableAgent = "codex";
let reviewerAvailable = false;
let runnerId: string;

export default {
  covers: ["src/repository-config/**", "src/runner-models/index.ts", "src/loop/orchestrator.ts"],
  summary:
    "Trusted repository profiles survive a retry and unusable profiles produce one thought per role.",
  secondIssue: true,
  ownerHasRunner: (_q, _id, agent) => syncSteps(() => agent === availableAgent),
  itemRunners: (_q, _id, profile) =>
    syncSteps(() => ({
      repository: ACME.repository,
      agent: profile.agent,
      model: profile.model ?? null,
      runners:
        profile.agent === availableAgent
          ? [{ id: runnerId, name: "test", rejection: null, hostConfig: null }]
          : [],
    })),
  readRepositoryConfig: async () => {
    reads++;
    const model = commit === initial ? "gpt-6.2-sol" : "missing";
    const reviewer = commit === initial ? "claude" : "opencode";
    return {
      ...parseRepositoryConfig(`version: 1
agents:
  implementer: { agent: codex, model: ${model}, effort: high, fast: false }
  reviewer: { agent: ${reviewer}, model: opus, effort: high }
`),
      mainCommit: commit,
    };
  },
  repositoryProfile: (_q, _itemId, _role, profile) =>
    syncSteps(() => {
      if (profile.agent === "opencode" && !reviewerAvailable) return "no usable agent account";
      if (profile.model === "missing")
        return "the model is missing from eligible runners' probed catalogs";
      return profile;
    }),
  agent(input) {
    if (input.purpose !== "implement") return [];
    turns++;
    commit = updated;
    throw new AgentServiceError("Overloaded");
  },
  async run(proof) {
    const { pair } = await workspaceWithRunners(proof.store);
    runnerId = await pair("test", 2, null);
    await seed(proof.store, (q) => q.orm.delete(q.t.workspaceRepository));
    const snapshot = async (issueId: string) => {
      const item = (await listWorkItems(proof.store)).find((row) => row.linearIssueId === issueId);
      return proof.store.run(function* (q) {
        return (yield* getRunProfileSteps(q, item!.currentRunId!)) as Record<
          string,
          unknown
        > | null;
      });
    };
    await proof.delegate();
    await proof.waitFor("first issue retries", () => turns === 2);
    const first = await snapshot(ACME.issueId);
    proof.expect(
      "both roles use the first main commit after the retry, with one read",
      reads === 1 &&
        Bun.deepEquals(first?.profiles, {
          implementer: { agent: "codex", model: "gpt-6.2-sol", effort: "high" },
          reviewer: { agent: "claude", model: "opus", effort: "high" },
        }) &&
        Bun.deepEquals(first?.sources, { implementer: "repository", reviewer: "repository" }) &&
        first?.mainCommit === initial &&
        proof.launches.filter((launch) => launch.profile?.model === "gpt-6.2-sol").length === 2,
      { reads, first },
    );
    availableAgent = "claude";
    const thoughts = () =>
      proof.linear.progress.filter(
        ({ kind, body }) => kind === "thought" && body.startsWith("`.agents/paws.yaml` asks for "),
      );
    const lines: string[] = [];
    const restore = setJournalSink((line) => void lines.push(line));
    try {
      await proof.delegate(ACME_B);
      await proof.waitFor(
        "second issue starts and reports both fallbacks",
        () => turns >= 3 && thoughts().length === 2,
      );
    } finally {
      restore();
    }
    const second = await snapshot(ACME_B.issueId);
    proof.expect(
      "the second issue reads the updated file, uses both workspace defaults and explains why",
      Bun.deepEquals(second?.profiles, {
        implementer: { agent: "claude", model: null },
        reviewer: { agent: "codex", model: null },
      }) &&
        Bun.deepEquals(second?.sources, { implementer: "workspace", reviewer: "workspace" }) &&
        second?.mainCommit === updated &&
        thoughts().some(({ body }) => body.includes("the model is missing")) &&
        thoughts().some(({ body }) => body.includes("no usable agent account")),
      { second, thoughts: thoughts() },
    );
    const refused = lines.filter((line) => line.startsWith("repository profile refused "));
    proof.expect(
      "the second run journals one refusal line per role",
      refused.length === 2 &&
        refused.some(
          (line) =>
            line.includes("role=implementer") &&
            line.includes('requested="codex missing high"') &&
            line.includes(`reason="the model is missing from eligible runners' probed catalogs"`) &&
            line.includes('using="claude (default model)"'),
        ) &&
        refused.some(
          (line) => line.includes("role=reviewer") && line.includes("no usable agent account"),
        ),
      refused,
    );
    await writeAgentSettings(process.env.PAWS_HOME!, {
      defaults: {
        implementer: { agent: "opencode", model: null },
        reviewer: { agent: "codex", model: null },
      },
    });
    availableAgent = "opencode";
    reviewerAvailable = true;
    await proof.waitFor("replacement retry picks up Settings", () => turns >= 4);
    const retried = await snapshot(ACME_B.issueId);
    proof.expect(
      "the retry uses current Settings and accepts the now-available repository reviewer",
      reads === 2 &&
        retried?.mainCommit === updated &&
        Bun.deepEquals(retried?.sources, { implementer: "workspace", reviewer: "repository" }) &&
        proof.launches.some(
          ({ purpose, profile }) => purpose === "implement" && profile?.agent === "opencode",
        ),
      retried,
    );
  },
} satisfies Proof;
