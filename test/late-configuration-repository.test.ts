import path from "node:path";
import { expect, test } from "bun:test";
import type { FakeScript } from "../src/acp/testing/script";
import { writeOk } from "./e2e-harness";
import { runCiFix } from "./loop-e2e-support";
import { seed, withoutForeignKeys } from "./pglite-fixtures";

test("a repository that becomes the configuration repository after Closeout passed asks a person before the merge", async () => {
  const flow = ".paws/workflows/default.yaml";
  const change = {
    failRounds: 0,
    publicUrl: "https://paws.example.test",
    repositoryConfig: 'version: 1\nmerge:\n  rule_files:\n    ".paws/**": checks\n',
    implement: (_run: number, worktree: string): FakeScript["steps"] => [
      writeOk(worktree, "ok\n"),
      { type: "fs_write", path: path.join(worktree, flow), content: "a: 1\n" },
      { type: "end" },
    ],
  };
  const other = await runCiFix({ ...change, async whileCiRuns() {} });
  expect(other.state, other.detail).toBe("merged");
  const result = await runCiFix({
    ...change,
    async whileCiRuns(db) {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workflowSource)
          .values({ workspaceId: "w", repository: "pmdroid/paws-demo" })
          .onConflictDoNothing(),
      );
    },
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.merged).toBe(0);
}, 120_000);
