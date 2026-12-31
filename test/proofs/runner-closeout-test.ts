import { repositoryIdOf, ulid } from "../../src/core";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import {
  getCloseoutProgress,
  getItemCandidate,
  getWorkItemRepository,
  listWorkItems,
} from "../../src/db";
import { createRunnerResults } from "../../src/runner-results";
import { createRunnerWork } from "../../src/runner-work";
import { workspaceWithRunners } from "../runner-slot-fixture";
import { seed } from "../pglite-fixtures";
import { RUNNER_LEASE_MS, RunnerResultSchema } from "../../src/runner-protocol";
import candidateCi, { checks } from "./candidate-ci-shards";
import { ACME, type Proof } from "./harness";
import { checksOf } from "../closeout-runner";

let pendingAtTurnEnd = false;
let checksElapsed = 0;
let paired: { runnerId: string; workspaceId: string };

export default {
  covers: [
    "src/plugins/builtins/checks/**",
    "src/loop/checks-stage.ts",
    ...candidateCi.covers,
    "src/runner-runtime/**",
    "src/runner-work/**",
    "src/runner-worker/**",
    "src/closeout/session-report.ts",
  ],
  summary:
    "Closeout accepts a checks command that takes longer than one lease before pull request CI.",
  policy: candidateCi.policy
    .replace("    run_in: ci\n", "")
    .replace('full_on: ["widgets.txt"]', 'always: ["widgets.test.ts"]'),
  agent: candidateCi.agent,
  remoteExecution(db) {
    const remote = candidateCi.remoteExecution(db);
    return {
      ...remote,
      agentForItem() {
        const run = remote.agentForItem();
        return async (options) => {
          if (checksOf(options)) {
            const [item] = await listWorkItems(db);
            const runId = item!.currentRunId!;
            const setRun = (status: "active" | "ended") =>
              seed(db, (q) => q.orm.update(q.t.run).set({ status }).where(eq(q.t.run.id, runId)));
            const repo = (await getWorkItemRepository(db, item!.id))!;
            const setRemote = (remoteUrl: string) =>
              seed(db, (q) =>
                q.orm
                  .update(q.t.workItemRepository)
                  .set({ remoteUrl })
                  .where(eq(q.t.workItemRepository.itemId, item!.id)),
              );
            const remoteUrl = `https://github.com/${ACME.repository}.git`;
            const repository = {
              id: repositoryIdOf(repo),
              baseSha: (await getItemCandidate(db, item!.id))!.sha,
            };
            const start = Date.now();
            let now = start;
            const work = createRunnerWork({
              store: db,
              eventKey: Buffer.alloc(32),
              now: () => now,
            });
            const identity = {
              ...paired,
              itemId: item!.id,
              runId,
              repository,
              issuedAt: start,
              expiresAt: start + 10 * RUNNER_LEASE_MS,
            };
            await setRemote(remoteUrl);
            await setRun("active");
            try {
              await work.assign({
                ...identity,
                type: "run",
                id: "agent",
                generation: 1,
                prompt: "Implement",
                profile: { agent: "opencode", model: null },
              });
              await work.finish(runId, 1);
              await work.assign({
                ...identity,
                type: "checks",
                id: "checks",
                generation: 2,
                closeoutRulesFirst: true,
                rulecheckMode: checksOf(options)!.rulecheckMode,
              });
              await work.acknowledge(paired.runnerId, "checks");
              await assert.rejects(work.currentAsync(runId, 1), /fenced/);
              for (let beat = 0; beat < 3; beat++) {
                now += RUNNER_LEASE_MS;
                const reply = await work.heartbeat(paired.runnerId, {}, undefined, undefined, [
                  { runId, generation: 2 },
                ]);
                assert.equal(reply.leases[0]?.expiresAt, now + RUNNER_LEASE_MS);
              }
              const result = await run(options);
              const key = { ...paired, runId, generation: 2, commandId: "checks" };
              const { token } = await work.issueGrant(key);
              await createRunnerResults({ store: db, work, now: () => now }).submit({
                ...key,
                token,
                result: RunnerResultSchema.parse({
                  ...result,
                  commandId: key.commandId,
                  executionId: ulid(now),
                }),
              });
              await work.finish(runId, 2);
              checksElapsed = now - start;
              return result;
            } finally {
              await setRun("ended");
              await setRemote(repo.remoteUrl);
            }
          }
          assert(options.checkpoint !== false || options.role !== "implementer");
          if (options.role !== "implementer") return run(options);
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
    const { workspace, userId, pair } = await workspaceWithRunners(proof.store, ACME.repository);
    paired = { workspaceId: workspace.id, runnerId: await pair("checks-proof") };
    await proof.start(ACME, { actor: { workspaceId: workspace.id, userId } });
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
        checksElapsed >= 3 * RUNNER_LEASE_MS &&
        opened &&
        state === "merge_queue" &&
        body.includes("| test |") &&
        !body.includes("from CI run") &&
        runnerChecks.length === 1 &&
        runnerChecks.every((fromCi) => !fromCi.includes("test")) &&
        candidatePushes.length === 0 &&
        candidateRequests.length === 0 &&
        proof.github.merged.size === 0,
      {
        pendingAtTurnEnd,
        checksElapsed,
        state,
        candidatePushes,
        candidateRequests,
        runnerChecks,
        body,
      },
    );
    const [item] = await listWorkItems(proof.store);
    const progress = item?.acceptedHead
      ? await getCloseoutProgress(proof.store, item.id, item.acceptedHead)
      : null;
    const selection = progress?.steps.find(({ id }) => id === "test")?.testSelection;
    proof.expect(
      "Closeout saved the runner's selected test file as evidence for the accepted head",
      selection?.head === item?.acceptedHead &&
        selection?.targets?.includes("widgets.test.ts") === true,
      selection,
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
