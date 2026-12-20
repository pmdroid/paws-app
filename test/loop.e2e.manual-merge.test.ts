import { expect, test } from "bun:test";
import { parseRepositoryConfig } from "../src/repository-config";
import { writeOk } from "./e2e-harness";
import { runCiFix } from "./loop-e2e-support";

test("ordinary Linear delegation durably pins manual merge at admission", async () => {
  const projectId = "5722a20d-05eb-4681-9d97-4011cbb1cd4b";
  let config = `version: 1\nmerge: {manual_merge_only: {linear_projects: [${projectId}]}}`;
  const result = await runCiFix({
    failRounds: 0,
    projectId,
    stopOnceManualMergePinned: true,
    profiles: { readRepositoryConfig: async () => parseRepositoryConfig(config) },
    implement: (_run, worktree) => {
      config = "version: 1";
      return [writeOk(worktree, "ok\n"), { type: "end" }];
    },
  });
  expect(result.manualMergeOnly, result.detail).toBe(true);
  expect(result.merged).toBe(0);
}, 120_000);
