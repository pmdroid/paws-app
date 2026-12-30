import { expect, test } from "bun:test";
import { RETRY_NEW_VM } from "../core";
import type { RunnerAvailability } from "../db";
import { RUNNER_OFFLINE_MS, runnerWaitReason, waitForRunner } from "./runner-wait";

const goldbox: RunnerAvailability = {
  id: "runner-1",
  name: "goldbox",
  status: "active",
  revoked: false,
  lastSeenAt: 1_000,
};

test("a paused, revoked or offline runner has a waiting reason", () => {
  expect(runnerWaitReason(goldbox, 1_000)).toBeNull();
  expect(runnerWaitReason({ ...goldbox, status: "draining" }, 1_000)).toBeNull();
  expect(runnerWaitReason(null, 1_000)).toBeNull();
  expect(runnerWaitReason({ ...goldbox, status: "paused" }, 1_000)).toBe(
    "Waiting: runner goldbox is paused. Resume it on the Runners page.",
  );
  expect(runnerWaitReason({ ...goldbox, revoked: true }, 1_000)).toBe(
    "Waiting for a runner. The previous runner was removed.",
  );
  expect(runnerWaitReason(goldbox, 1_000 + RUNNER_OFFLINE_MS)).toBe(
    "Waiting: runner goldbox is offline. Start it again so it reconnects.",
  );
});

function harness(
  states: RunnerAvailability[],
  answers: string[] = [],
  asked?: () => { answer(): string | null; cancel(): void },
) {
  let now = 0;
  const shown: (string | null)[] = [];
  const notified: string[] = [];
  const asks: number[] = [];
  const cancelled: number[] = [];
  return {
    shown,
    notified,
    asked: asks,
    cancelled,
    run: () =>
      waitForRunner({
        runner: () => states.shift() ?? goldbox,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
        waiting: (reason) => shown.push(reason),
        notify: (reason) => notified.push(reason),
        ask: () => {
          const index = asks.push(now) - 1;
          return {
            answer: () => answers[index] ?? null,
            cancel: () => {
              cancelled.push(index);
            },
          };
        },
        ...(asked === undefined ? {} : { asked: async () => asked() }),
        askAfterMs: 30,
        pollMs: 10,
      }),
  };
}

const paused = { ...goldbox, status: "paused" as const, lastSeenAt: null };

test("an available runner is not held", async () => {
  const wait = harness([]);
  expect(await wait.run()).toBe("available");
  expect(wait.shown).toEqual([]);
  expect(wait.notified).toEqual([]);
});

test("a paused runner is shown once, asked about after the limit, and released on resume", async () => {
  const wait = harness(Array.from({ length: 6 }, () => paused));
  expect(await wait.run()).toBe("available");
  const reason = "Waiting: runner goldbox is paused. Resume it on the Runners page.";
  expect(wait.notified).toEqual([reason]);
  expect(wait.shown).toEqual([reason, null]);
  expect(wait.asked).toEqual([30]);
  expect(wait.cancelled).toEqual([0]);
});

test("keep waiting asks again after another wait and replacement ends the wait", async () => {
  const wait = harness(
    Array.from({ length: 20 }, () => paused),
    ["Keep waiting", RETRY_NEW_VM],
  );
  expect(await wait.run()).toBe("replaced");
  expect(wait.asked).toEqual([30, 70]);
  expect(wait.cancelled).toEqual([]);
  expect(wait.shown.at(-1)).toBeNull();
});

test("a question asked before a restart is adopted instead of asked again", async () => {
  let answer: string | null = null;
  const states = Array.from({ length: 10 }, () => paused);
  const wait = harness(states, [], () => ({
    answer: () => {
      if (states.length < 5) answer = RETRY_NEW_VM;
      return answer;
    },
    cancel: () => {},
  }));
  expect(await wait.run()).toBe("replaced");
  expect(wait.asked).toEqual([]);
});

test("issue VM waits name the VM without directing the owner to manage its runner", () => {
  const runner = { ...goldbox, issueVm: true, lastSeenAt: null };
  expect(runnerWaitReason(runner, 1_000)).toBe("Waiting: the issue VM's runner is offline.");
  expect(runnerWaitReason({ ...runner, revoked: true }, 1_000)).toBe(
    "Waiting: the issue VM's runner was removed.",
  );
});

test("an offline runner asks at thirty minutes and gives a fresh window after Keep waiting", async () => {
  let now = 0;
  const asks: number[] = [];
  const runner = { ...goldbox, lastSeenAt: null };
  const result = await waitForRunner({
    runner: () => runner,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      if (now > 3_601_000) throw new Error("Missed the replacement answer");
    },
    waiting: () => {},
    notify: () => {},
    ask: () => {
      asks.push(now);
      return {
        answer: () => (asks.length === 1 ? "Keep waiting" : RETRY_NEW_VM),
        cancel: () => {},
      };
    },
    pollMs: 500,
  });
  expect(asks).toEqual([1_800_000, 3_600_500]);
  expect(result).toBe("replaced");
});

test("a runner returning immediately before the deadline needs no question", async () => {
  let now = 0;
  const result = await waitForRunner({
    runner: () => ({ ...goldbox, lastSeenAt: now >= 1_799_999 ? now : null }),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    waiting: () => {},
    notify: () => {},
    ask: () => {
      throw new Error("The runner is back");
    },
    pollMs: 1_799_999,
  });
  expect(result).toBe("available");
});

test("a restart and a removal update the runner reason without restarting the wait", async () => {
  let now = 1_799_000;
  const saved = new Map<number, string>();
  const asked: number[] = [];
  const result = await waitForRunner({
    runner: () => ({ ...paused, revoked: now > 1_799_000 }),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      if (now > 1_801_000) throw new Error("Missed the saved deadline");
    },
    deadline: async (line) => {
      saved.set(now, line);
      return 1_800_000;
    },
    waiting: () => {},
    notify: () => {},
    ask: () => {
      asked.push(now);
      return { answer: () => RETRY_NEW_VM, cancel: () => {} };
    },
    pollMs: 500,
  });
  expect(result).toBe("replaced");
  expect(asked).toEqual([1_800_000]);
  expect(saved.get(1_799_500)).toBe("Waiting for a runner. The previous runner was removed.");
});
