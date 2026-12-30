import assert from "node:assert/strict";
import { join } from "node:path";
import { listWorkItemEventRows, listWorkItemsByStates } from "../src/db";
import { fakeMergeReadiness } from "../packages/plugin-github/src/github";
import { CI_TEST_SHARDS } from "../test/ci-shards";
import { runProof } from "../test/proofs/harness";

export const workloads = ["narrow", "full-suite", "in-turn-pass", "without-test"] as const;
export type Workload = (typeof workloads)[number];
export type Timing = { acceptedMs: number; mergedMs: number };

async function sample(workload: Workload) {
  const root = process.env.PAWS_VERIFY_ROOT;
  assert(root);
  const broad = workload !== "narrow";
  const holdMerge = workload === "in-turn-pass" || workload === "without-test";
  const ciDelay = workload === "full-suite" ? 90_000 : 60_000;
  const changed = broad ? "scripts/value.ts" : "src/value.ts";
  let timing: Timing | undefined;
  const result = await runProof(
    workload,
    {
      covers: [],
      summary: workload,
      ciPending: holdMerge,
      files: {
        "scripts/value.ts": "export const value = 1;\n",
        "src/value.ts": "export const value = 1;\n",
        "src/value.test.ts":
          'import { test, expect } from "bun:test"; import { value } from "./value"; test("value", () => expect(value).toBeGreaterThan(0));\n',
        "src/other.test.ts": 'import { test } from "bun:test"; test("other", () => {});\n',
      },
      policy: `specVersion: "0.1"
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["bun", "test"]
    timeoutSeconds: 20
    select: { runner: bun, full_on: ["scripts/**"] }
    ci: "test (*)"
${workload === "full-suite" ? "    run_in: ci" : ""}
`,
      agent(input) {
        assert.equal(input.purpose, "implement");
        const cwd = input.worktree;
        return [
          { type: "fs_write", path: join(cwd, changed), content: "export const value = 2;\n" },
          { type: "terminal", command: "git", args: ["add", changed], cwd },
          {
            type: "terminal",
            command: "git",
            args: [
              "-c",
              "user.name=Agent",
              "-c",
              "user.email=agent@example.invalid",
              "commit",
              "-qm",
              "Change value",
            ],
            cwd,
          },
          ...(workload === "without-test" || workload === "full-suite"
            ? []
            : [{ type: "run_check" as const, id: "test" }]),
        ];
      },
      async run(proof) {
        let readyAt = Infinity;

        const request = proof.github.client.request.bind(proof.github.client);
        proof.github.client.request = async (req) => {
          const response = await request(req);
          if (req.path === "/graphql" && workload === "full-suite") {
            const body = response.body as ReturnType<typeof fakeMergeReadiness>;
            const rollup = body?.data?.repository?.object?.statusCheckRollup;
            if (rollup) {
              if (!Number.isFinite(readyAt)) readyAt = performance.now() + ciDelay;
              rollup.contexts.nodes = CI_TEST_SHARDS.map((name) => ({
                name,
                conclusion: performance.now() >= readyAt ? "SUCCESS" : null,
                detailsUrl: "https://github.com/acme/app/actions/runs/1/job/1",
              }));
            }
          }
          return response;
        };
        await proof.start();
        const terminal = await proof.waitFor(
          "benchmark reaches a terminal state",
          async () => {
            if (holdMerge && !Number.isFinite(readyAt) && proof.github.opened.length)
              readyAt = performance.now() + ciDelay;
            if (holdMerge && performance.now() >= readyAt) proof.github.ci.pending = false;
            return ["merged", "failed", "manual", "cancelled", "awaiting_input"].includes(
              (await proof.itemState()) ?? "",
            );
          },
          240_000,
        );
        assert(
          terminal && (await proof.itemState()) === "merged",
          JSON.stringify(await proof.transitions()),
        );
        assert.equal(proof.launches.length, 1);
        if (workload !== "without-test" && workload !== "full-suite") {
          const [test] = proof.closeoutReports();
          assert(
            test?.startsWith("test passed.") ||
              test?.includes("Paws takes it from the candidate's CI run"),
            test ?? "The scripted agent did not report the test result",
          );
        }
        assert((await proof.originMainFiles()).includes(changed));
        const [item] = await listWorkItemsByStates(proof.store, ["merged"]);
        assert(item);
        const events = await listWorkItemEventRows(proof.store, item.id);
        const dispatch = events.find(({ event }) => event === "dispatched");
        const accepted = events.find(({ event }) => event === "closeout_accepted");
        const merged = events.find(({ toState }) => toState === "merged");
        assert(
          dispatch && accepted && merged && dispatch.at <= accepted.at && accepted.at <= merged.at,
        );
        timing = { acceptedMs: accepted.at - dispatch.at, mergedMs: merged.at - dispatch.at };
      },
    },
    root,
  );
  assert(result.passed && timing, JSON.stringify(result.assertions));
  return timing;
}

if (import.meta.main) {
  const workload = workloads.find((name) => name === process.argv[2]);
  assert(workload);
  const resultFile = process.argv[3];
  assert(resultFile);
  globalThis.fetch = Object.assign(
    () => Promise.reject(new Error("Network calls are disabled during samples")),
    { preconnect: () => undefined },
  );
  await Bun.write(resultFile, JSON.stringify(await sample(workload)));
  process.exit(0);
}
