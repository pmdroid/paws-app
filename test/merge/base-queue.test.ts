import { expect, test } from "bun:test";
import type { Db } from "../../src/db";
import { baseHasMergeQueue } from "../../src/merge/base-queue";
import type { ChangeStateResult } from "../../src/plugins";
import { changeState, HEAD, known, stubHost, unread } from "./change-state";

const NEW = "c".repeat(40);

/* Why: `answer` gives what the host says about one change. */
function asking(answer: (number: number, head: string) => ChangeStateResult) {
  const store = {} as Db;
  let reads = 0;
  const host = stubHost({
    state: async ({ number }, head) => {
      reads++;
      return answer(number, head);
    },
  });
  const ask = (number: number) =>
    baseHasMergeQueue(
      store,
      {
        host,
        change: { repository: "acme/app", number },
        head: HEAD,
        repository: { owner: "acme", repo: "app", remoteUrl: "https://github.com/acme/app" },
        pull: { number, url: null },
        signal: new AbortController().signal,
      },
      0,
    );
  return { ask, reads: () => reads };
}

const onto = (branch: string, queue: boolean): ChangeStateResult => {
  const { change } = changeState();
  return {
    outcome: "ready",
    state: changeState({
      change: { ...change, base: { ...change.base, branch } },
      rules: known({ upToDate: false, queue, requiredChecks: [] }),
    }),
  };
};

test("what Paws read for one base branch isn't used for another", async () => {
  const { ask } = asking((number) => (number === 1 ? onto("release", true) : onto("main", false)));
  expect(await ask(1)).toBe(true);
  expect(await ask(2)).toBe(false);
});

test("the rules of main are read once for all its changes", async () => {
  const { ask, reads } = asking(() => onto("main", true));
  expect([await ask(1), await ask(2)]).toEqual([true, true]);
  expect(reads()).toBe(1);
});

test("a head that moved meanwhile doesn't hide the queue", async () => {
  const { ask } = asking((_number, head) =>
    head === NEW ? onto("main", true) : { outcome: "head_moved", head: NEW },
  );
  expect(await ask(1)).toBe(true);
});

test("rules that can't be read are asked again the next time", async () => {
  const { ask, reads } = asking(() => ({
    outcome: "ready",
    state: changeState({ rules: unread }),
  }));
  expect(await ask(1)).toBe(false);
  const before = reads();
  expect(await ask(1)).toBe(false);
  expect(reads()).toBeGreaterThan(before);
});

test("one failed read of the rules doesn't hide the queue", async () => {
  let failed = 0;
  const { ask } = asking(() =>
    failed++ === 0
      ? { outcome: "ready", state: changeState({ rules: unread }) }
      : onto("main", true),
  );
  expect(await ask(1)).toBe(true);
});
