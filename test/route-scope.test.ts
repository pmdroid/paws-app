import { expect, test } from "bun:test";
import type { AgentProfile } from "../src/config";
import { syncSteps } from "../src/db";
import { parseRepositoryConfig } from "../src/repository-config";
import { writeOk } from "./e2e-harness";
import { lines, runCiFix } from "./loop-e2e-support";

const settings = {
  defaults: {
    implementer: { agent: "claude", model: null },
    reviewer: { agent: "codex", model: "test-codex-model" },
  },
  presets: {
    small: {
      implementer: { agent: "claude", model: "test-claude-model" },
      reviewer: { agent: "codex", model: "test-codex-model" },
    },
  },
} as const;

async function routed(write: string) {
  const launches: { prompt: string; pulls: number }[] = [];
  const result = await runCiFix({
    failRounds: 0,
    linearTaskModes: true,
    agentSettings: settings,
    classification: JSON.stringify({
      mode: "code",
      estimate: { paths: ["ok.txt"], files: 1, lines: 1, confident: true },
    }),
    profiles: {
      readRepositoryConfig: async () =>
        parseRepositoryConfig(
          `version: 1\nagents:\n  routing:\n    - { name: text, preset: small, paths: ["*.txt"], max_files: 2, max_lines: 40 }\n`,
        ),
      repositoryProfile: (_q, _id, _role, profile) => syncSteps(() => profile as AgentProfile),
    },
    implement(run, worktree, seen) {
      launches.push({ prompt: seen.prompt, pulls: seen.pulls });
      return [writeOk(worktree, run === 1 ? write : "ok\n"), { type: "end" }];
    },
  });
  return { ...result, launches };
}

test("a routed candidate inside its route opens a pull request", async () => {
  const result = await routed("ok\n");
  expect(result.state, result.detail).toBe("merged");
  expect(result.launches, result.detail).toHaveLength(1);
  expect(result.pullBodies, result.detail).toHaveLength(1);
  expect(result.resumes, result.detail).toEqual([]);
}, 120_000);

test("an oversized routed candidate queues a fresh resume before any publication call", async () => {
  const result = await routed(lines(41));
  expect(result.resumes, result.detail).toEqual([
    expect.objectContaining({ reason: "review", freshRun: true }),
  ]);
  expect(String((result.resumes[0] as { handoff: string }).handoff)).toContain(
    "routing rule text: 41 lines, over max_lines 40.",
  );
  expect(
    result.launches.map((launch) => launch.pulls),
    result.detail,
  ).toEqual([0, 0]);
  expect(result.state, result.detail).toBe("merged");
  expect(result.pullBodies, result.detail).toHaveLength(1);
}, 120_000);
