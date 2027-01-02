import { acceptedBundles } from "./run-bundle-fake";
import { workRefusal } from "./paws-refusal";
import { test, expect } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentSignInError, RunnerRequestError } from "../src/runner-daemon";
import { openRunnerRuntime } from "../src/runner-runtime";
import { sourceRepository } from "./local/source-repository";
import { waitFor } from "./wait-for";
import {
  RUNNER_LEASE_GRACE_MS,
  ProviderRefreshUnavailable,
  SIGN_IN_RETRY,
  type RunnerCommand,
  type RunnerResult,
} from "../src/runner-protocol";

async function fixture(
  options: {
    alive?: boolean;
    cancel?: boolean;
    log?: string;
    phase?: string;
    exit?: string;
    unit?: string;
    resume?: boolean;
    gitError?: string;
    gitFailures?: number;
    outageTries?: number;
    loseFirstReceipt?: boolean;
    stalled?: boolean;
    plugin?: boolean | "network" | "outage" | "provider";
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "paws-runtime-failure-"));
  const { repository, networkGit } = sourceRepository(root);
  const now = Date.now();
  let clock = 0;
  const spool = {
    root: join(root, "spool"),
    runnerUid: process.getuid!(),
  };
  mkdirSync(spool.root);
  chmodSync(spool.root, 0o700);
  const shared = {
    id: "command",
    runnerId: "runner",
    workspaceId: "workspace",
    runId: "run",
    itemId: "item",
    generation: 1,
    issuedAt: now,
    expiresAt: now + 3_600_000,
    profile: { agent: "claude" as const, model: null },
    prompt: "signed prompt",
  };
  const command: RunnerCommand = {
    ...shared,
    type: "run",
    repository,
  };
  const paired = {
    phase: "paired" as const,
    runnerId: "runner",
    workspaceId: "workspace",
    fingerprint: "fixture",
    expiresAt: now + 3_600_000,
  };
  const commands: RunnerCommand[] = [
    options.plugin
      ? {
          ...shared,
          type: "run",
          repository,
          account: { bindingId: "binding", accountId: "account" },
          profile: { agent: "fixture-agent", model: null },
          provider: {
            providerId: "fixture-agent",
            implementationVersion: "1.0.0",
            runnerIntegrationId: "codex",
            settingsSnapshotId: "a".repeat(64),
          },
        }
      : command,
  ];
  const results: RunnerResult[] = [];
  const errors: string[] = [];
  const events: unknown[] = [];
  const starts: string[] = [];
  const unblock = Promise.withResolvers<void>();
  let gitCalls = 0;
  let resumes = 0;
  let outages = options.outageTries ?? (options.plugin === "outage" ? 2 : 0);
  const runtime = await openRunnerRuntime({
    root,
    spool,
    results: {
      root: join(root, "results"),
      runnerUid: process.getuid!(),
    },
    repositoryRoot: join(root, "repositories"),
    home: root,
    now: () => now,
    monotonic: () => clock,
    onError: (error) => errors.push(error.message),
    async networkGit(input) {
      gitCalls++;
      if (options.gitError && gitCalls <= (options.gitFailures ?? Infinity))
        throw new Error(options.gitError);
      if (options.stalled)
        await Promise.race([
          unblock.promise,
          new Promise<void>((_, reject) =>
            input.signal!.addEventListener("abort", () => reject(input.signal!.reason), {
              once: true,
            }),
          ),
        ]);
      await networkGit(input);
    },
    broker: {
      async start(id) {
        if (options.phase) {
          mkdirSync(join(root, "results", id), { recursive: true, mode: 0o700 });
          chmodSync(join(root, "results"), 0o700);
          writeFileSync(join(root, "results", id, "phase.txt"), options.phase, { mode: 0o600 });
        }
        starts.push(id);
        return { alreadyAdmitted: false };
      },
      async stop() {},
      alive: () => options.alive ?? true,
      exitStatus: async () => options.exit,
      unitResult: async () => options.unit,
      ...(options.resume
        ? {
            async resume() {
              resumes++;
            },
          }
        : {}),
      log: () => options.log ?? "worker output line\nTypeError: boom",
    },
    daemon: {
      ...acceptedBundles(),
      async prepareCredentials() {
        if (outages-- > 0)
          throw new AgentSignInError("sign_in_retry", {
            cause: new RunnerRequestError(503, "POST", "/v1", 1),
          });
        if (options.plugin === "outage") return;
        if (options.plugin === "provider")
          throw new AgentSignInError("sign_in_retry", {
            cause: await workRefusal(new ProviderRefreshUnavailable()),
          });
        if (options.plugin === "network") throw new Error("private network details");
        if (options.plugin) throw new AgentSignInError("sign_in_refused");
      },
      status: () => paired,
      async heartbeat() {
        return { leases: [{ runId: "run", generation: 1, expiresAt: now + 60_000 }], fenced: [] };
      },
      async pollCommands() {
        return { commands, rejected: [] };
      },
      pendingCommands: () => commands,
      async acknowledgeCommand() {},
      async issueRunGrant() {
        return { token: "token", expiresAt: now + 60_000 };
      },
      async sendEvent({ event }) {
        events.push(event);
        if (options.loseFirstReceipt && events.length === 1)
          throw new RunnerRequestError(503, "POST", "/events");
        return { duplicate: false };
      },
      async answers() {
        return { answers: [] };
      },
      async postResult(_runId, _generation, result) {
        results.push(result);
        return { duplicate: false };
      },
      async uploadArtifact() {
        return { ok: true };
      },
      async uploadTranscript(_runId, chunk) {
        return { offset: chunk.offset, duplicate: false };
      },
      async finishTranscript() {
        return { uri: "transcript" };
      },
    },
  });
  await runtime.tick();
  if (options.plugin !== "outage" && !options.loseFirstReceipt)
    await waitFor(
      () => starts.length > 0 || results.length > 0 || (!!options.gitError && errors.length > 0),
    );
  return {
    runtime,
    starts,
    events,
    results,
    errors,
    commands,
    gitCalls: () => gitCalls,
    unblock: unblock.resolve,
    resumes: () => resumes,
    advance: (ms: number) => {
      clock += ms;
    },
    cleanup: async () => {
      await runtime.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5);
}

test("a worker that exits without a result reports a failure with its log tail", async () => {
  const f = await fixture({ alive: false });
  try {
    await f.runtime.tick();
    await until(() => f.results.length > 0);
    expect(f.results).toHaveLength(1);
    expect(f.results[0]!.stopReason).toBe("error");
    expect(f.results[0]!.errorMessage).toContain("worker exited without a result");
    expect(f.results[0]!.errorMessage).toContain("TypeError: boom");
    expect(f.errors.join("\n")).toContain("worker exited without a result");
  } finally {
    await f.cleanup();
  }
});

test("a plugin network fault reports a retryable runner failure without asking for sign-in", async () => {
  const f = await fixture({ plugin: "network" });
  try {
    await until(() => f.results.length > 0);
    expect(f.results[0]!.authRequired).toBe(false);
    expect(f.results[0]!.errorMessage).toContain("Retry");
    expect(f.results[0]!.errorMessage).not.toMatch(/Sign in|private|worker output/);
    expect(f.starts).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("a lost preparation receipt replays the start before checkout, without spending a Git attempt", async () => {
  const f = await fixture({ loseFirstReceipt: true });
  try {
    await waitFor(() => f.errors.length === 1);
    f.advance(9_999);
    await f.runtime.tick();
    expect(f.gitCalls()).toBe(0);
    f.advance(1);
    await f.runtime.tick();
    await waitFor(() => f.starts.length === 1);
    expect(f.events.slice(0, 3)).toMatchObject([
      { type: "progress", notice: true, preparation: "started", text: "Preparing the repository." },
      { type: "progress", notice: true, preparation: "started", text: "Preparing the repository." },
      {
        type: "progress",
        preparation: "retrying",
        text: expect.stringContaining("Preparing the repository, attempt 1. "),
      },
    ]);
    expect(f.results).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
});

test("a launch that can't reach Paws for its sign-in waits and starts later", async () => {
  const f = await fixture({ plugin: "outage", outageTries: 8 });
  try {
    for (const [i, pause] of [10, 30, 60, 120, 120, 120, 120, 120].entries()) {
      await waitFor(() => f.errors.length === i + 1);
      f.advance(pause * 1000);
      await f.runtime.tick();
    }
    await waitFor(() => f.starts.length === 1);
    expect(f.results).toEqual([]);
    expect(f.errors).toEqual(Array(8).fill(SIGN_IN_RETRY));
  } finally {
    await f.cleanup();
  }
});

test("a provider that can't renew the sign-in now ends the command, so its VM isn't held", async () => {
  const f = await fixture({ plugin: "provider" });
  try {
    await until(() => f.results.length > 0);
    expect(f.results[0]!.errorMessage).toContain(SIGN_IN_RETRY);
    expect(f.results[0]!.authRequired).not.toBe(true);
    expect(f.starts).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("a refused plugin renewal ends its command before checkout or worker launch", async () => {
  const f = await fixture({ plugin: true });
  try {
    await until(() => f.results.length > 0);
    expect(f.results).toHaveLength(1);
    expect(f.results[0]!.authRequired).toBe(true);
    expect(f.results[0]!.errorMessage).toContain("Sign in again");
    expect(f.results[0]!.errorMessage).not.toContain("worker output");
    expect(f.starts).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("a launch that fails on a git error reports a run failure within one tick", async () => {
  const gitError = [
    "From /tmp/paws-publication-x/repo",
    " - [deleted] (none) -> test/timeout-fix",
    "fatal: could not fetch 914306a from promisor remote",
  ].join("\n");
  const f = await fixture({ gitError });
  try {
    await until(() => f.results.length > 0);
    expect(f.results).toHaveLength(1);
    expect(f.results[0]!.stopReason).toBe("error");
    expect(f.results[0]!.errorMessage).toContain("could not fetch 914306a from promisor remote");
    expect(f.results[0]!.failureReason).toEqual("preparation_failed");
    expect(f.gitCalls()).toBe(1);
  } finally {
    await f.cleanup();
  }
});

test("repository errors back off four times, then report the command without credentials", async () => {
  const gitError =
    "fatal: unable to access https://user:fake-secret@server/: Could not resolve host: github.com";
  const f = await fixture({ gitError });
  try {
    for (const [i, pause] of [10, 30, 60, 120].entries()) {
      f.advance(pause * 1000 - 1);
      await f.runtime.tick();
      expect(f.gitCalls()).toBe(i + 1);
      expect(f.results).toHaveLength(0);
      f.advance(1);
      await f.runtime.tick();
      await waitFor(() => f.errors.length >= i + 2);
    }
    await waitFor(() => f.results.length === 1);
    expect(f.gitCalls()).toBe(5);
    expect(f.starts).toEqual([]);
    expect(f.results[0]!.failureReason).toEqual("preparation_failed");
    expect(f.results[0]!.errorMessage).toContain("git clone");
    expect(f.results[0]!.errorMessage).toContain("acme/widgets");
    expect(f.results[0]!.errorMessage).toContain("Could not resolve host");
    expect(JSON.stringify([f.results, f.events, f.errors])).not.toContain("fake-secret");
    expect(f.events.at(-1)).toMatchObject({
      preparation: "finished",
      text: "Preparing the repository failed.",
    });
  } finally {
    await f.cleanup();
  }
});

test("two transient errors leave preparation able to launch the worker once", async () => {
  const f = await fixture({ gitError: "fetch failed", gitFailures: 2 });
  try {
    f.advance(10_000);
    await f.runtime.tick();
    await waitFor(() => f.errors.length === 2);
    f.advance(30_000);
    await f.runtime.tick();
    await waitFor(() => f.starts.length === 1);
    await f.runtime.tick();
    expect(f.starts).toHaveLength(1);
    expect(f.events).toEqual([
      { type: "progress", notice: true, preparation: "started", text: "Preparing the repository." },
      {
        type: "progress",
        notice: true,
        preparation: "retrying",
        text: expect.stringMatching(/^Preparing the repository, attempt 2\. .*fetch failed/s),
      },
      {
        type: "progress",
        notice: true,
        preparation: "retrying",
        text: expect.stringMatching(/^Preparing the repository, attempt 3\. .*fetch failed/s),
      },
      { type: "progress", notice: true, preparation: "finished", text: "The repository is ready." },
    ]);
  } finally {
    await f.cleanup();
  }
});

test.each([false, true])(
  "the forty minute preparation budget applies across retries, expires = %s",
  async (expires) => {
    const f = await fixture({ stalled: true, gitError: "fetch failed", gitFailures: 1 });
    try {
      f.advance(20 * 60_000);
      await f.runtime.tick();
      await waitFor(() => f.gitCalls() === 2);
      f.advance(20 * 60_000 - 1);
      await f.runtime.tick();
      expect(f.results).toHaveLength(0);
      if (expires) {
        f.advance(1);
        await f.runtime.tick();
        await waitFor(() => f.results.length > 0);
        expect(f.results[0]?.errorMessage).toContain("40 minutes");
        expect(f.results[0]?.failureReason).toEqual("preparation_failed");
        expect(f.starts).toEqual([]);
      } else {
        f.unblock();
        await waitFor(() => f.starts.length === 1);
        expect(f.results).toHaveLength(0);
      }
    } finally {
      await f.cleanup();
    }
  },
);

test("a lease watchdog interrupt reports a failure with its reason", async () => {
  const f = await fixture();
  try {
    f.advance(60_000 + RUNNER_LEASE_GRACE_MS);
    await until(() => f.results.length > 0);
    expect(f.results).toHaveLength(1);
    expect(f.results[0]!.errorMessage).toContain("lease deadline passed");
    expect(f.errors.join("\n")).toContain("lease deadline passed");
  } finally {
    await f.cleanup();
  }
});

test("a cancel from Paws stops the worker without reporting a failure", async () => {
  const f = await fixture();
  try {
    f.commands.push({
      id: "cancel",
      type: "cancel",
      runId: "run",
      generation: 1,
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    await f.runtime.tick();
    await Bun.sleep(100);
    expect(f.results).toHaveLength(0);
    expect(f.errors.join("\n")).toContain("cancelled by Paws");
  } finally {
    await f.cleanup();
  }
});

test("a missing result reports the exit code and last worker phase", async () => {
  const f = await fixture({
    alive: false,
    log: '{"event":"worker_phase","phase":"checkout"}\n{"event":"worker_phase","phase":"agent"}\nRunner worker exited with code 1\n',
  });
  try {
    await f.runtime.tick();
    await until(() => f.results.length > 0);
    expect(f.results[0]!.errorMessage).toContain("worker exited with code 1 during phase agent");
  } finally {
    await f.cleanup();
  }
});

test("persisted phase and unit exit status survive verbose worker output", async () => {
  const f = await fixture({
    alive: false,
    phase: "agent",
    exit: "signal 9",
    log: "verbose output\n".repeat(500),
  });
  try {
    await f.runtime.tick();
    await until(() => f.results.length > 0);
    expect(f.results[0]!.errorMessage).toContain("worker exited with signal 9 during phase agent");
    expect(f.results[0]!.failureReason).toBe("worker_stalled");
  } finally {
    await f.cleanup();
  }
});

test("an OOM kill during Closeout names the closeout phase, not the one before it", async () => {
  const f = await fixture({
    alive: false,
    log: '{"event":"worker_phase","phase":"mise"}\n{"event":"worker_phase","phase":"closeout"}\n',
    exit: "signal 9",
    unit: "oom-kill",
  });
  try {
    await f.runtime.tick();
    await until(() => f.results.length > 0);
    expect(f.results[0]!.failureReason).toBe("out_of_memory");
    expect(f.results[0]!.errorMessage).toContain("ran out of memory during phase closeout");
  } finally {
    await f.cleanup();
  }
});

test("a saved closeout phase names the closeout phase", async () => {
  const f = await fixture({ alive: false, phase: "closeout", exit: "signal 9", unit: "oom-kill" });
  try {
    await f.runtime.tick();
    await until(() => f.results.length > 0);
    expect(f.results[0]!.errorMessage).toContain("ran out of memory during phase closeout");
  } finally {
    await f.cleanup();
  }
});

test("a worker unit the OOM killer ended reports out_of_memory with the runner's memory", async () => {
  const f = await fixture({
    alive: false,
    phase: "agent",
    exit: "signal 9",
    unit: "oom-kill",
    resume: true,
  });
  try {
    await f.runtime.tick();
    await until(() => f.results.length > 0);
    expect(f.resumes()).toBe(0);
    expect(f.results[0]!.failureReason).toBe("out_of_memory");
    expect(f.results[0]!.errorMessage).toMatch(
      /the runner ran out of memory during phase agent \(\d+\.\d GB on this runner\)/,
    );
  } finally {
    await f.cleanup();
  }
});
