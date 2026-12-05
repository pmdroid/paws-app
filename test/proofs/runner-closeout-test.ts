import candidateCi, { checks } from "./candidate-ci-shards";
import type { Proof } from "./harness";

let pendingAtTurnEnd = false;
let checksCommandDispatched = false;

export default {
  covers: [...candidateCi.covers, "src/acp/run.ts", "src/acp/ask-team.ts"],
  summary: "OpenCode ends its turn and the runner checks command runs test before pull request CI.",
  policy: candidateCi.policy,
  agent: candidateCi.agent,
  remoteExecution(db) {
    const remote = candidateCi.remoteExecution(db);
    return {
      ...remote,
      agentForItem() {
        const run = remote.agentForItem();
        return async (options) => {
          if (options.checksCommand) checksCommandDispatched = true;
          if (options.checkpoint === false || options.role !== "implementer") return run(options);
          const result = await run({ ...options, profile: { agent: "opencode", model: null } });
          const report = JSON.parse(result.closeoutReport ?? "{}") as { pending?: string[] };
          pendingAtTurnEnd =
            result.stopReason === "end_turn" && report.pending?.includes("test") === true;
          return result;
        };
      },
    };
  },
  ciPending: true,
  files: {
    "widgets.test.ts":
      'import { test, expect } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("widget count", () => expect(readFileSync("widgets.txt", "utf8")).toBe("12\\n"));\n',
  },
  async run(proof) {
    await proof.delegate();
    const opened = await proof.waitFor(
      "Closeout accepts the candidate and opens the pull request while CI is pending",
      () => proof.github.opened.length === 1,
    );
    const candidatePushes = proof.github.git.calls.filter((args) =>
      args.some((arg) => arg.includes("refs/heads/paws-ci/")),
    );
    const candidateRequests = proof.github.calls.filter(({ path }) =>
      /paws-ci|actions\/workflows\/ci\.yml\/runs/.test(path),
    );
    const state = await proof.itemState();
    const body = proof.github.opened[0]?.body ?? "";
    const runnerChecks = checks.map(({ fromCi }) => fromCi ?? []);
    proof.expect(
      "OpenCode leaves test pending, the checks command passes it, and pull request CI is still pending",
      pendingAtTurnEnd &&
        checksCommandDispatched &&
        opened &&
        state === "merge_queue" &&
        body.includes("- test (command): passed attempt") &&
        !body.includes("from CI run") &&
        runnerChecks.length > 0 &&
        runnerChecks.every((fromCi) => !fromCi.includes("test")) &&
        candidatePushes.length === 0 &&
        candidateRequests.length === 0 &&
        proof.github.merged.size === 0,
      {
        pendingAtTurnEnd,
        checksCommandDispatched,
        state,
        candidatePushes,
        candidateRequests,
        runnerChecks,
        body,
      },
    );
    proof.github.ci.pending = false;
    proof.expect(
      "the pull request merges when its CI passes",
      await proof.waitFor(
        "pull request CI passes and the item merges",
        async () => (await proof.itemState()) === "merged",
      ),
      { state: await proof.itemState() },
    );
  },
} satisfies Proof;
