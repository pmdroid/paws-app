import { expect, test } from "bun:test";
import { PULL_MERGEABLE_RETRY_MS, readPullMergeable } from "./pull-mergeable";
import type { GitHubClient } from "./types";

function read(mergeable: (boolean | null)[], status = 200) {
  const sleeps: number[] = [];
  let reads = 0;
  const client: GitHubClient = {
    async request() {
      const value = mergeable[Math.min(reads++, mergeable.length - 1)];
      return { status, body: { state: "open", mergeable: value, head: { sha: "h" } } };
    },
  };
  const result = readPullMergeable({
    client,
    owner: "acme",
    repo: "widgets",
    prNumber: 7,
    tokenProvider: { mode: "app", tokenFor: async () => "synthetic-token" },
    sleep: async (ms) => void sleeps.push(ms),
  });
  return { result, sleeps, reads: () => reads };
}

test("a computed mergeable state is read once, without a retry", async () => {
  const pull = read([false]);
  expect((await pull.result)?.merges).toBe("conflict");
  expect(pull.reads()).toBe(1);
  expect(pull.sleeps).toEqual([]);
});

test("a mergeable state GitHub still computes is retried every 2 s, at most 3 times", async () => {
  const pull = read([null]);
  expect((await pull.result)?.merges).toBe("unknown");
  expect(pull.reads()).toBe(4);
  expect(pull.sleeps).toEqual([
    PULL_MERGEABLE_RETRY_MS,
    PULL_MERGEABLE_RETRY_MS,
    PULL_MERGEABLE_RETRY_MS,
  ]);
});

test("a missing pull request returns null", async () => {
  expect(await read([null], 404).result).toBeNull();
});
