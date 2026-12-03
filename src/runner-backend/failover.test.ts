import { describe, expect, spyOn, test } from "bun:test";
import type { RunAgentOptions, RunAgentResult } from "../acp";
import { quotaSignal, RecoveryBudgetExhausted, usageLimitCause } from "../core";
import {
  failoverCallId,
  RetryableRunnerError,
  runWithFailover,
  UsageLimitPause,
  MAX_RECOVERIES,
  type FailoverAttempt,
  type FailoverLedger,
  type UsageLimit,
} from "./failover";

const RESET = Date.parse("2026-10-21T18:00:00.000Z");

function done(): RunAgentResult {
  return {
    role: "implementer",
    stopReason: "end_turn",
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
  };
}

function input(signal?: AbortSignal): RunAgentOptions {
  return {
    role: "implementer",
    itemId: "item",
    runId: "run",
    prompt: "Implement the task.",
    worktreePath: "/nonexistent",
    pawsRoot: "/nonexistent",
    ...(signal ? { signal } : {}),
  };
}

function limited(runnerId: string, resetsAt: number | null) {
  return new RetryableRunnerError(
    runnerId,
    "The runner agent exhausted its observed quota.",
    "/nonexistent/acp.jsonl",
    false,
    { resetsAt },
  );
}

/** A fake runner fleet and clock: `place` decides where each attempt runs. */
function fleet(place: (limit: UsageLimit | undefined, now: number) => string | UsageLimitPause) {
  const clock = { now: RESET - 3 * 3_600_000 };
  const calls: { runnerId: string; excluded: string[]; prompt: string; at: number }[] = [];
  const pauses: { resumeAt: number; resetsAt: number | null; at: number }[] = [];
  const outcomes: (RetryableRunnerError | "done")[] = [];
  const attempt: FailoverAttempt = async (options, excluded, limit) => {
    const placed = place(limit, clock.now);
    if (placed instanceof UsageLimitPause) throw placed;
    calls.push({
      runnerId: placed,
      excluded: [...excluded],
      prompt: options.prompt,
      at: clock.now,
    });
    const outcome = outcomes.shift() ?? "done";
    if (outcome === "done") return done();
    throw outcome;
  };
  const wait = {
    now: () => clock.now,
    async pause(limit: UsageLimitPause) {
      pauses.push({ resumeAt: limit.resumeAt, resetsAt: limit.resetsAt, at: clock.now });
      clock.now = limit.resumeAt;
    },
  };
  return { clock, calls, pauses, outcomes, attempt, wait };
}

/** One runner whose account is cooled down until the limit's resume time. */
function oneRunner(limit: UsageLimit | undefined, now: number) {
  if (limit && limit.resumeAt > now)
    return new UsageLimitPause("claude", limit.resumeAt, limit.resetsAt, limit.runnerId);
  return "agentbox";
}

describe("usage limits pause the task instead of failing it", () => {
  test("a usage limit mid-run pauses until the reset plus a minute, then continues on the same runner", async () => {
    const runners = fleet(oneRunner);
    runners.outcomes.push(limited("agentbox", RESET));
    const result = await runWithFailover(
      input(),
      runners.attempt,
      async () => undefined,
      runners.wait,
    );
    expect(result.stopReason).toBe("end_turn");
    expect(runners.pauses).toEqual([
      { resumeAt: RESET + 60_000, resetsAt: RESET, at: RESET - 3 * 3_600_000 },
    ]);
    expect(runners.calls.map((call) => call.runnerId)).toEqual(["agentbox", "agentbox"]);
    expect(runners.calls[1]!.excluded).toEqual([]);
    expect(runners.calls[1]!.at).toBe(RESET + 60_000);
    expect(runners.calls[1]!.prompt).toContain("Implement the task.");
    expect(runners.calls[1]!.prompt).toContain(
      "The agent stopped at its usage limit. Continue the same task from where it stopped.",
    );
  });

  test("waiting for the same account's reset spends no recovery", async () => {
    const runners = fleet(oneRunner);
    for (let index = 0; index < 5; index++) runners.outcomes.push(limited("agentbox", null));
    const result = await runWithFailover(
      input(),
      runners.attempt,
      async () => undefined,
      runners.wait,
    );
    expect(result.stopReason).toBe("end_turn");
    expect(runners.calls).toHaveLength(6);
    expect(runners.pauses).toHaveLength(5);
    expect(runners.pauses[0]!.resumeAt - runners.pauses[0]!.at).toBe(15 * 60_000);
    expect(runners.calls.at(-1)!.prompt.match(/usage limit/g)).toHaveLength(1);
  });

  test("moving to another account after a usage limit spends a recovery", async () => {
    const runners = fleet((limit) => (limit ? "spare-box" : "agentbox"));
    runners.outcomes.push(
      limited("agentbox", RESET),
      new RetryableRunnerError("spare-box", "Interrupted"),
      new RetryableRunnerError("spare-box", "Lost the session"),
    );
    await expect(
      runWithFailover(input(), runners.attempt, async () => undefined, runners.wait),
    ).rejects.toMatchObject({ name: "RecoveryBudgetExhausted", attempts: 3, repeated: false });
    expect(runners.calls).toHaveLength(MAX_RECOVERIES + 1);
    expect(runners.pauses).toEqual([]);
  });

  test("placement pauses that would not wait stop instead of spinning", async () => {
    let attempts = 0;
    const runners = fleet(() => {
      attempts++;
      return new UsageLimitPause("claude", RESET, null, null);
    });
    await expect(
      runWithFailover(input(), runners.attempt, async () => undefined, runners.wait),
    ).rejects.toBeInstanceOf(RecoveryBudgetExhausted);
    expect(attempts).toBe(MAX_RECOVERIES + 2);
    expect(runners.pauses).toHaveLength(MAX_RECOVERIES + 1);
    expect(runners.pauses.slice(1).every((pause) => pause.at === RESET)).toBe(true);
  });

  test("waiting for every account to recover spends no attempt budget", async () => {
    let waits = 0;
    const runners = fleet((_limit, now) => {
      if (waits >= 6) return "agentbox";
      waits++;
      return new UsageLimitPause("claude", now + 30 * 60_000, null, null);
    });
    const result = await runWithFailover(
      input(),
      runners.attempt,
      async () => undefined,
      runners.wait,
    );
    expect(result.stopReason).toBe("end_turn");
    expect(runners.pauses).toHaveLength(6);
    expect(runners.calls).toHaveLength(1);
  });

  test("an unknown reset resumes at the account's recheck time", async () => {
    const runners = fleet(oneRunner);
    runners.outcomes.push(
      new RetryableRunnerError("agentbox", "quota", undefined, false, {
        resetsAt: null,
        recheckAt: RESET - 3 * 3_600_000 + 40 * 60_000,
      }),
    );
    await runWithFailover(input(), runners.attempt, async () => undefined, runners.wait);
    expect(runners.pauses.map((pause) => pause.resumeAt)).toEqual([
      RESET - 3 * 3_600_000 + 40 * 60_000,
    ]);
  });

  test("a usage limit after the budget is spent waits for the reset instead of moving", async () => {
    const runners = fleet(() => "agentbox");
    runners.outcomes.push(
      new RetryableRunnerError("agentbox", "Interrupted"),
      new RetryableRunnerError("agentbox", "Lost the session"),
      limited("agentbox", RESET),
    );
    const result = await runWithFailover(
      input(),
      runners.attempt,
      async () => undefined,
      runners.wait,
    );
    expect(result.stopReason).toBe("end_turn");
    expect(runners.pauses.map((pause) => pause.resumeAt)).toEqual([RESET + 60_000]);
    expect(runners.calls.at(-1)!.at).toBe(RESET + 60_000);
  });

  test("work that cannot start for a usage limit waits for the reset", async () => {
    let cooled = true;
    const runners = fleet((_limit, now) => {
      if (cooled) {
        cooled = false;
        return new UsageLimitPause("claude", RESET + 60_000, RESET, null);
      }
      expect(now).toBe(RESET + 60_000);
      return "agentbox";
    });
    const result = await runWithFailover(
      input(),
      runners.attempt,
      async () => undefined,
      runners.wait,
    );
    expect(result.stopReason).toBe("end_turn");
    expect(runners.pauses).toHaveLength(1);
    expect(runners.calls).toHaveLength(1);
  });

  test("a second runner with an available account takes the work without waiting", async () => {
    const runners = fleet((limit) => (limit ? "spare-box" : "agentbox"));
    runners.outcomes.push(limited("agentbox", RESET));
    await runWithFailover(input(), runners.attempt, async () => undefined, runners.wait);
    expect(runners.pauses).toEqual([]);
    expect(runners.calls.map((call) => call.runnerId)).toEqual(["agentbox", "spare-box"]);
    expect(runners.calls[1]!.at).toBe(runners.calls[0]!.at);
  });

  test("two runners on one account both at the limit wait for the reset instead of failing", async () => {
    const runners = fleet((limit, now) => {
      if (!limit) return "agentbox";
      if (limit.runnerId === "agentbox") return "goldbox";
      if (limit.resumeAt > now)
        return new UsageLimitPause("claude", limit.resumeAt, limit.resetsAt, limit.runnerId);
      return "agentbox";
    });
    runners.outcomes.push(limited("agentbox", RESET), limited("goldbox", RESET));
    const result = await runWithFailover(
      input(),
      runners.attempt,
      async () => undefined,
      runners.wait,
    );
    expect(result.stopReason).toBe("end_turn");
    expect(runners.pauses).toHaveLength(1);
    expect(runners.calls.map((call) => call.runnerId)).toEqual(["agentbox", "goldbox", "agentbox"]);
    expect(runners.calls[2]!.at).toBe(RESET + 60_000);
  });

  test("Stop ends the wait", async () => {
    const stop = new AbortController();
    const runners = fleet(oneRunner);
    runners.outcomes.push(limited("agentbox", RESET));
    const run = runWithFailover(input(stop.signal), runners.attempt, async () => undefined, {
      now: () => runners.clock.now,
      pause: () =>
        new Promise<void>((_resolve, reject) =>
          stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true }),
        ),
    });
    await Bun.sleep(1);
    stop.abort(new Error("cancelled"));
    await expect(run).rejects.toThrow("cancelled");
    expect(runners.calls).toHaveLength(1);
  });

  test("without a pause port, a usage limit still fails over as before", async () => {
    const runners = fleet(() => "agentbox");
    runners.outcomes.push(limited("agentbox", RESET));
    await runWithFailover(input(), runners.attempt, async () => undefined);
    expect(runners.calls[1]!.excluded).toEqual(["agentbox"]);
  });
});

describe("a review whose agent is limited everywhere moves to the fallback profile", () => {
  const claude = { agent: "claude" as const, model: "opus" };
  const codex = { agent: "codex" as const, model: "gpt-6-sol" };
  function review(fallbackProfile?: typeof codex): RunAgentOptions {
    return {
      ...input(),
      role: "reviewer",
      profile: claude,
      ...(fallbackProfile ? { fallbackProfile } : {}),
    };
  }
  function reviewers() {
    const profiles: (string | null)[] = [];
    const progress: string[] = [];
    let first = true;
    const attempt: FailoverAttempt = async (options, _excluded, limit) => {
      if (options.profile?.agent === "claude" && limit && limit.resumeAt > RESET - 3_600_000)
        throw new UsageLimitPause("claude", limit.resumeAt, limit.resetsAt, limit.runnerId);
      profiles.push(options.profile ? `${options.profile.agent}/${options.profile.model}` : null);
      if (first) {
        first = false;
        throw limited("agentbox", RESET);
      }
      return { ...done(), role: "reviewer" };
    };
    const pauses: number[] = [];
    const wait = {
      now: () => RESET - 3 * 3_600_000,
      async pause(limit: UsageLimitPause) {
        pauses.push(limit.resumeAt);
      },
    };
    const onEvent: RunAgentOptions["onEvent"] = (event) => {
      if (event.type === "progress") progress.push(event.text);
    };
    return { profiles, progress, pauses, attempt, wait, onEvent };
  }

  test("Claude at its weekly limit on every runner reviews with Codex instead of waiting", async () => {
    const runners = reviewers();
    const result = await runWithFailover(
      { ...review(codex), onEvent: runners.onEvent },
      runners.attempt,
      async () => undefined,
      runners.wait,
    );
    expect(result.stopReason).toBe("end_turn");
    expect(runners.profiles).toEqual(["claude/opus", "codex/gpt-6-sol"]);
    expect(runners.pauses).toEqual([]);
    expect(runners.progress).toEqual([
      "claude reached its usage limit on every runner. Reviewing with codex gpt-6-sol instead.",
    ]);
  });

  test("a Codex usage limit moves the review to the configured fallback", async () => {
    const reset = new Date(2030, 10, 11, 6, 35).getTime();
    const { resetsAt } = quotaSignal(
      `Run failed during agent: ${usageLimitCause(reset)}`,
      reset - 3_600_000,
    )!;
    expect(resetsAt).toBe(reset);
    const reviewed: string[] = [];
    const pauses: number[] = [];
    const attempt: FailoverAttempt = async (options, _excluded, limit) => {
      if (options.profile?.agent === "codex" && limit)
        throw new UsageLimitPause("codex", limit.resumeAt, limit.resetsAt, limit.runnerId);
      reviewed.push(options.profile!.agent);
      if (options.profile?.agent === "codex")
        throw new RetryableRunnerError(
          "agentbox",
          "The reviewer agent reached its usage limit.",
          "/nonexistent/acp.jsonl",
          false,
          { resetsAt },
        );
      return { ...done(), role: "reviewer" };
    };
    const result = await runWithFailover(
      { ...input(), role: "reviewer", profile: codex, fallbackProfile: claude },
      attempt,
      async () => undefined,
      {
        now: () => reset - 3_600_000,
        async pause(limit: UsageLimitPause) {
          pauses.push(limit.resumeAt);
        },
      },
    );
    expect(result.stopReason).toBe("end_turn");
    expect(reviewed).toEqual(["codex", "claude"]);
    expect(pauses).toEqual([]);
  });

  test("without a fallback profile the review waits for the reset as before", async () => {
    const runners = reviewers();
    await runWithFailover(review(), runners.attempt, async () => undefined, runners.wait);
    expect(runners.profiles).toEqual(["claude/opus", "claude/opus"]);
    expect(runners.pauses).toEqual([RESET + 60_000]);
  });
});

describe("agent settings changed during a quota wait", () => {
  const claude = { agent: "claude" as const, model: "opus" };
  const codex = { agent: "codex" as const, model: "gpt-6-sol" };

  test("retries the same invocation using the changed profile without its stale quota", async () => {
    let profiles: Awaited<ReturnType<NonNullable<RunAgentOptions["resolveProfiles"]>>> = {
      profile: claude,
    };
    const attempted: string[] = [];
    await runWithFailover(
      { ...input(), ...profiles, resolveProfiles: async () => profiles },
      async (options, excluded, limit) => {
        attempted.push(options.profile!.agent);
        if (attempted.length === 1) throw new UsageLimitPause("claude", RESET, RESET, null);
        expect(excluded).toEqual([]);
        expect(limit).toBeUndefined();
        return done();
      },
      async () => undefined,
      {
        now: () => RESET - 60_000,
        async pause(_limit, changed) {
          expect(await changed?.()).toBe(false);
          profiles = { profile: codex };
          expect(await changed?.()).toBe(true);
        },
      },
    );
    expect(attempted).toEqual(["claude", "codex"]);
  });

  test("unchanged settings preserve the active fallback after its own quota pause", async () => {
    const profiles = { profile: claude, fallbackProfile: codex };
    const attempted: string[] = [];
    await runWithFailover(
      { ...input(), ...profiles, role: "reviewer", resolveProfiles: async () => ({ ...profiles }) },
      async (options) => {
        attempted.push(options.profile!.agent);
        if (attempted.length < 3)
          throw new UsageLimitPause(options.profile!.agent, RESET, RESET, null);
        return done();
      },
      async () => undefined,
      {
        now: () => RESET - 60_000,
        async pause(_limit, changed) {
          expect(await changed?.()).toBe(false);
        },
      },
    );
    expect(attempted).toEqual(["claude", "codex", "codex"]);
  });

  test("settings changes do not reset the usage retry budget", async () => {
    let profiles = { profile: claude as RunAgentOptions["profile"] };
    let attempts = 0;
    let waits = 0;
    await expect(
      runWithFailover(
        { ...input(), ...profiles, resolveProfiles: async () => profiles },
        async (options) => {
          attempts++;
          throw new UsageLimitPause(options.profile!.agent, RESET, RESET, null);
        },
        async () => undefined,
        {
          now: () => RESET - 60_000,
          async pause(_limit, changed) {
            waits++;
            profiles = { profile: profiles.profile!.agent === "claude" ? codex : claude };
            expect(await changed?.()).toBe(true);
          },
        },
      ),
    ).rejects.toBeInstanceOf(RecoveryBudgetExhausted);
    expect(attempts).toBe(MAX_RECOVERIES + 1);
    expect(waits).toBe(MAX_RECOVERIES + 1);
  });

  test("a fallback added while waiting is used", async () => {
    let profiles: Awaited<ReturnType<NonNullable<RunAgentOptions["resolveProfiles"]>>> = {
      profile: claude,
    };
    const attempted: string[] = [];
    await runWithFailover(
      { ...input(), ...profiles, role: "reviewer", resolveProfiles: async () => profiles },
      async (options) => {
        attempted.push(options.profile!.agent);
        if (options.profile!.agent === "claude")
          throw new UsageLimitPause("claude", RESET, RESET, null);
        return done();
      },
      async () => undefined,
      {
        now: () => RESET - 60_000,
        async pause(_limit, changed) {
          profiles = { profile: claude, fallbackProfile: codex };
          expect(await changed?.()).toBe(true);
        },
      },
    );
    expect(attempted).toEqual(["claude", "claude", "codex"]);
  });
});

test("a failed named account binding is excluded on its own, not its whole runner", async () => {
  const excluded: string[][] = [];
  let attempts = 0;
  await runWithFailover(
    input(),
    async (_options, avoid) => {
      excluded.push([...avoid]);
      if (++attempts === 1)
        throw new RetryableRunnerError(
          "runner-1",
          "The runner agent requires sign-in.",
          undefined,
          false,
          undefined,
          false,
          false,
          "binding-a",
        );
      if (attempts === 2) throw new RetryableRunnerError("runner-2", "Interrupted");
      return done();
    },
    async () => {},
  );
  expect(excluded).toEqual([[], ["binding-a"], ["binding-a", "runner-2"]]);
});

test("the final failure exhausts the recovery budget even after the deadline", async () => {
  let now = 0;
  let attempt = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    await expect(
      runWithFailover(
        { ...input(), timeoutMs: 100 },
        async () => {
          throw new RetryableRunnerError("runner", `Failure ${++attempt}`);
        },
        async () => {
          if (attempt === 3) now = 101;
        },
      ),
    ).rejects.toMatchObject({ name: "RecoveryBudgetExhausted", attempts: 3 });
  } finally {
    clock.mockRestore();
  }
});

function memoryLedger() {
  const rows: (Parameters<FailoverLedger["record"]>[0] & { closed: boolean })[] = [];
  const ledger: FailoverLedger = {
    async load(policyKey) {
      const open = rows.filter((row) => !row.closed);
      const mine = open.filter((row) => row.policyKey === policyKey);
      return {
        ...(open.some((row) => row.failure)
          ? { stops: open.flatMap((row) => (row.failure ? [row.failure] : [])) }
          : {}),
        excluded: [...new Set(mine.map((row) => row.excludedKey).filter(Boolean))],
        recoveries: open.filter(
          (row, index) =>
            row.outcome !== "usage_limit" ||
            (open[index + 1] !== undefined && open[index + 1]!.runnerId !== row.runnerId),
        ).length,
      };
    },
    async record(entry) {
      rows.push({ ...entry, closed: false });
    },
    async finish() {
      for (const row of rows) row.closed = true;
    },
  };
  return { rows, ledger };
}

describe("persisted fallback attempts", () => {
  test("a restart keeps the failed binding out instead of trying A, B, then A again", async () => {
    const { rows, ledger } = memoryLedger();
    const seen: string[][] = [];
    await expect(
      runWithFailover(
        input(),
        async (_options, avoid) => {
          seen.push([...avoid]);
          if (seen.length === 1)
            throw new RetryableRunnerError(
              "runner-1",
              "The runner agent requires sign-in.",
              undefined,
              false,
              undefined,
              false,
              false,
              "binding-a",
            );
          throw new Error("Paws stopped");
        },
        async () => {},
        undefined,
        ledger,
      ),
    ).rejects.toThrow("Paws stopped");
    const resumed: string[][] = [];
    await runWithFailover(
      input(),
      async (_options, avoid) => {
        resumed.push([...avoid]);
        return done();
      },
      async () => {},
      undefined,
      ledger,
    );
    expect(seen).toEqual([[], ["binding-a"]]);
    expect(resumed).toEqual([["binding-a"]]);
    expect(rows.map((row) => [row.outcome, row.runnerId, row.excludedKey])).toEqual([
      ["failed", "runner-1", "binding-a"],
    ]);
  });

  test("the failure budget spent before a restart is not granted again", async () => {
    const { ledger } = memoryLedger();
    const reasons: Record<string, string> = {
      "runner-1": "Interrupted",
      "runner-2": "Lost the session",
      "runner-3": "Crashed",
    };
    const fail = (runnerId: string) => new RetryableRunnerError(runnerId, reasons[runnerId]!);
    let calls = 0;
    await expect(
      runWithFailover(
        input(),
        async () => {
          calls++;
          if (calls === 1) throw fail("runner-1");
          throw new Error("Paws stopped");
        },
        async () => {},
        undefined,
        ledger,
      ),
    ).rejects.toThrow("Paws stopped");
    const after: string[] = [];
    await expect(
      runWithFailover(
        input(),
        async () => {
          const runnerId = `runner-${after.length + 2}`;
          after.push(runnerId);
          throw fail(runnerId);
        },
        async () => {},
        undefined,
        ledger,
      ),
    ).rejects.toBeInstanceOf(RecoveryBudgetExhausted);
    expect(after).toEqual(["runner-2", "runner-3"]);
  });

  test("the same failure on another runner after a restart includes both attempts", async () => {
    const { ledger } = memoryLedger();
    const first = new RetryableRunnerError("runner-1", "Worker 12 exited");
    const second = new RetryableRunnerError("runner-2", "Worker 34 exited");
    await expect(
      runWithFailover(
        input(),
        async () => {
          throw first;
        },
        async () => {
          throw new Error("Paws stopped");
        },
        undefined,
        ledger,
      ),
    ).rejects.toThrow("Paws stopped");
    await expect(
      runWithFailover(
        input(),
        async () => {
          throw second;
        },
        async () => {},
        undefined,
        ledger,
      ),
    ).rejects.toMatchObject({
      repeated: true,
      attempts: 2,
      stops: [
        { where: "runner-1", reason: first.message },
        { where: "runner-2", reason: second.message },
      ],
    });
  });

  test("the old execution is recorded before it settles, so an unconfirmed teardown keeps the attempt", async () => {
    const { rows, ledger } = memoryLedger();
    const order: string[] = [];
    const tracked: FailoverLedger = {
      ...ledger,
      async record(entry) {
        order.push("record");
        await ledger.record(entry);
      },
    };
    await expect(
      runWithFailover(
        input(),
        async () => {
          throw new RetryableRunnerError("runner-1", "Interrupted");
        },
        async () => {
          order.push("settle");
          throw new Error("teardown unconfirmed");
        },
        undefined,
        tracked,
      ),
    ).rejects.toThrow("teardown unconfirmed");
    expect(order).toEqual(["record", "settle"]);
    expect(await ledger.load(rows[0]!.policyKey)).toEqual({
      excluded: ["runner-1"],
      recoveries: 1,
      stops: [expect.objectContaining({ where: "runner-1", reason: "Interrupted" })],
    });
  });

  test("a handover spends a recovery, and a pure wait is not recorded", async () => {
    const { rows, ledger } = memoryLedger();
    const runners = fleet((limit, now) =>
      limit && limit.resumeAt > now
        ? new UsageLimitPause("claude", limit.resumeAt, limit.resetsAt, limit.runnerId)
        : "agentbox",
    );
    runners.outcomes.push(
      new RetryableRunnerError("old", "Handed over", undefined, false, undefined, false, true),
      limited("agentbox", RESET),
    );
    await runWithFailover(input(), runners.attempt, async () => {}, runners.wait, ledger);
    expect(runners.pauses).toHaveLength(1);
    expect(rows.map((row) => [row.outcome, row.excludedKey])).toEqual([
      ["handed_over", "old"],
      ["usage_limit", ""],
    ]);
  });

  test("recoveries spent before a restart stay spent", async () => {
    const { ledger } = memoryLedger();
    for (let event = 0; event <= MAX_RECOVERIES; event++)
      await ledger.record({
        policyKey: JSON.stringify([null, null, null]),
        outcome: "failed",
        runnerId: `runner-${event}`,
        excludedKey: `runner-${event}`,
      });
    let calls = 0;
    await expect(
      runWithFailover(
        input(),
        async () => {
          calls++;
          return done();
        },
        async () => {},
        fleet(oneRunner).wait,
        ledger,
      ),
    ).rejects.toBeInstanceOf(RecoveryBudgetExhausted);
    expect(calls).toBe(0);
  });

  test("changed agent settings keep exclusions specific to the configuration", async () => {
    const { ledger } = memoryLedger();
    await ledger.record({
      policyKey: "another configuration",
      outcome: "failed",
      runnerId: "runner-1",
      excludedKey: "runner-1",
    });
    const seen: string[][] = [];
    await runWithFailover(
      input(),
      async (_options, avoid) => {
        seen.push([...avoid]);
        return done();
      },
      async () => {},
      undefined,
      ledger,
    );
    expect(seen).toEqual([[]]);
  });
});

test("a finished call closes its attempts, so a later call on the same run starts fresh", async () => {
  const { rows, ledger } = memoryLedger();
  let calls = 0;
  await runWithFailover(
    input(),
    async () => {
      if (++calls === 1) throw new RetryableRunnerError("runner-1", "Interrupted");
      return done();
    },
    async () => {},
    undefined,
    ledger,
  );
  expect(rows.map((row) => row.closed)).toEqual([true]);
  const seen: string[][] = [];
  await runWithFailover(
    input(),
    async (_options, avoid) => {
      seen.push([...avoid]);
      return done();
    },
    async () => {},
    undefined,
    ledger,
  );
  expect(seen).toEqual([[]]);
});

test("switching to saved settings keeps that configuration's spent failures and exclusions", async () => {
  const claude = { agent: "claude" as const, model: "opus" };
  const codex = { agent: "codex" as const, model: "gpt-6-sol" };
  const { ledger } = memoryLedger();
  const codexKey = JSON.stringify([["codex", "gpt-6-sol", null], null, null]);
  for (const runnerId of ["runner-1", "runner-2"])
    await ledger.record({
      policyKey: codexKey,
      outcome: "failed",
      runnerId,
      excludedKey: runnerId,
    });
  let profiles: Awaited<ReturnType<NonNullable<RunAgentOptions["resolveProfiles"]>>> = {
    profile: claude,
  };
  let now = RESET - 1;
  const attempted: [string, string[]][] = [];
  await expect(
    runWithFailover(
      { ...input(), ...profiles, resolveProfiles: async () => profiles },
      async (options, avoid) => {
        attempted.push([options.profile!.agent, [...avoid]]);
        if (attempted.length === 1) throw new UsageLimitPause("claude", RESET, RESET, null);
        throw new RetryableRunnerError("runner-3", "Interrupted");
      },
      async () => undefined,
      {
        now: () => now,
        async pause() {
          profiles = { profile: codex };
          now = RESET;
        },
      },
      ledger,
    ),
  ).rejects.toBeInstanceOf(RecoveryBudgetExhausted);
  expect(attempted).toEqual([
    ["claude", []],
    ["codex", ["runner-1", "runner-2"]],
  ]);
});

test("a reviewer call keeps its fallback identity across a restart that renumbers its run id", () => {
  const review = (runId: string, prompt = "Review base..head") =>
    failoverCallId({ ...input(), role: "reviewer", readOnly: true, runId, prompt });
  expect(review("rev-task-1")).toBe(review("rev-task-7"));
  expect(review("rev-task-1")).not.toBe(review("rev-task-1", "Review another head"));
  expect(failoverCallId({ ...input(), runId: "run-1" })).toBe("implementer:work:run-1");
  expect(failoverCallId({ ...input(), runId: "run-1", prepareOnly: true })).toBe(
    "implementer:prepare:run-1",
  );
});

describe("the transcript replayed after a failure stays small", () => {
  async function bigTranscript(): Promise<string> {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "paws-failover-replay-"));
    const lines = Array.from({ length: 300 }, (_, index) =>
      JSON.stringify({
        event: {
          type: "session_update",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: `tool-${index}`,
            status: "completed",
            _meta: { terminal_output: { data: `out-${index} ${"x".repeat(64 * 1024)}` } },
          },
        },
      }),
    );
    const path = join(root, "acp.jsonl");
    await writeFile(path, `${lines.join("\n")}\n`);
    return path;
  }

  test("a failure after a long turn sends a bounded replay that doesn't grow with each retry", async () => {
    const transcript = await bigTranscript();
    const runners = fleet(() => "agentbox");
    runners.outcomes.push(
      new RetryableRunnerError("agentbox", "The runner stopped.", transcript),
      new RetryableRunnerError("agentbox", "The runner stopped again.", transcript),
    );
    await runWithFailover(input(), runners.attempt, async () => undefined);
    const [, second, third] = runners.calls.map((call) => call.prompt.length);
    expect({
      calls: runners.calls.length,
      secondBounded: second! < 220_000,
      thirdBounded: third! < 220_000,
      notGrowing: third! < second! * 1.05,
      keepsTask: runners.calls[2]!.prompt.startsWith("Implement the task."),
    }).toEqual({
      calls: 3,
      secondBounded: true,
      thirdBounded: true,
      notGrowing: true,
      keepsTask: true,
    });
  });

  test("a usage limit after a long turn sends a bounded replay", async () => {
    const transcript = await bigTranscript();
    const runners = fleet(() => "agentbox");
    runners.outcomes.push(
      new RetryableRunnerError(
        "agentbox",
        "The runner agent exhausted its observed quota.",
        transcript,
        false,
        {
          resetsAt: RESET,
        },
      ),
    );
    await runWithFailover(input(), runners.attempt, async () => undefined);
    expect(runners.calls[1]!.prompt.length).toBeLessThan(220_000);
  });
});

describe("one recovery budget per turn", () => {
  test("two failures then a third raise the budget error naming each attempt", async () => {
    const runners = fleet(() => "agentbox");
    runners.outcomes.push(
      new RetryableRunnerError("runner-1", "Interrupted"),
      new RetryableRunnerError("runner-2", "Lost the session"),
      new RetryableRunnerError("runner-3", "Crashed"),
    );
    const run = runWithFailover(input(), runners.attempt, async () => undefined);
    await expect(run).rejects.toMatchObject({
      name: "RecoveryBudgetExhausted",
      attempts: 3,
      repeated: false,
      stops: [
        { where: "runner-1", reason: "Interrupted" },
        { where: "runner-2", reason: "Lost the session" },
        { where: "runner-3", reason: "Crashed" },
      ],
    });
    expect(runners.calls).toHaveLength(3);
  });

  test("the same failure on two runners stops after the second", async () => {
    const runners = fleet(() => "agentbox");
    runners.outcomes.push(
      new RetryableRunnerError("runner-1", "Worker exited with signal 9 in phase 01M8TF7Y"),
      new RetryableRunnerError("runner-2", "Worker exited with signal 15 in phase 01M8W0T3"),
    );
    await expect(
      runWithFailover(input(), runners.attempt, async () => undefined),
    ).rejects.toMatchObject({ name: "RecoveryBudgetExhausted", attempts: 2, repeated: true });
    expect(runners.calls).toHaveLength(2);
  });

  test("a handover spends a recovery", async () => {
    const runners = fleet(() => "agentbox");
    const handover = (runnerId: string) =>
      new RetryableRunnerError(runnerId, "Handed over", undefined, false, undefined, false, true);
    runners.outcomes.push(handover("runner-1"), handover("runner-2"), handover("runner-3"));
    await expect(
      runWithFailover(input(), runners.attempt, async () => undefined),
    ).rejects.toBeInstanceOf(RecoveryBudgetExhausted);
    expect(runners.calls).toHaveLength(3);
  });
});
