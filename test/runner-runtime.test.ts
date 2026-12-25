import { waitFor } from "./wait-for";
import { openWithWatchdog } from "./runtime-watchdog";
import { acceptedBundles } from "./run-bundle-fake";
import { test, expect } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDatabase } from "../src/runner-journal";
import { openExecutionJournal } from "../src/runner-journal";
import { openRunnerRuntime } from "../src/runner-runtime";
import type { RunnerCommand } from "../src/runner-protocol";

test("shutdown during a cancellation acknowledgment cannot admit another pending run", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-runtime-stop-"));
  const now = Date.now();
  const paired = {
    phase: "paired" as const,
    runnerId: "runner",
    workspaceId: "workspace",
    fingerprint: "fixture",
    expiresAt: now + 3_600_000,
  };
  const commands: RunnerCommand[] = [
    {
      id: "cancel",
      type: "cancel",
      runId: "other-run",
      generation: 1,
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: now,
      expiresAt: now + 60_000,
    },
    {
      id: "work",
      type: "run",
      runId: "live-run",
      itemId: "item",
      generation: 1,
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: now,
      expiresAt: now + 60_000,
      repository: {
        owner: "fixture",
        repo: "repository",
        remoteUrl: "https://github.com/fixture/repository.git",
        baseSha: "a".repeat(40),
      },
      profile: { agent: "claude", model: null },
      prompt: "Implement the assigned issue",
    },
  ];
  let acknowledgeEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    acknowledgeEntered = resolve;
  });
  let releaseAcknowledgment!: () => void;
  const acknowledgment = new Promise<void>((resolve) => {
    releaseAcknowledgment = resolve;
  });
  let releaseBrokerStop!: () => void;
  const brokerStop = new Promise<void>((resolve) => {
    releaseBrokerStop = resolve;
  });
  const calls: string[] = [];
  const runtime = await openRunnerRuntime({
    root,
    repositoryRoot: join(root, "repositories"),
    home: root,
    spool: { root: join(root, "spool"), runnerUid: 1001, agentGid: 1002 },
    results: { root: join(root, "results"), agentUid: 1002, resultsGid: 1003 },
    broker: {
      async start() {
        calls.push("start");
        return { alreadyAdmitted: false };
      },
      async stop() {
        calls.push("stop");
        await brokerStop;
      },
    },
    daemon: {
      ...acceptedBundles(),
      status: () => paired,
      async heartbeat() {
        return {
          leases: [{ runId: "live-run", generation: 1, expiresAt: now + 60_000 }],
          fenced: [],
        };
      },
      async pollCommands() {
        return { commands, rejected: [], deniedRepositories: [] };
      },
      pendingCommands: () => commands,
      async acknowledgeCommand(id) {
        calls.push(`ack:${id}`);
        if (id === "cancel") {
          acknowledgeEntered();
          await acknowledgment;
        }
      },
      async issueRunGrant() {
        calls.push("grant");
        return { token: Buffer.alloc(32, 1).toString("base64url"), expiresAt: now + 60_000 };
      },
      async sendEvent() {
        return { duplicate: false };
      },
      async answers() {
        return { answers: [] };
      },
      async postResult() {
        return { duplicate: false };
      },
      async repositoryCredential() {
        throw new Error("Repository access must not begin after shutdown");
      },
      async renewCertificate() {
        return paired;
      },
      async uploadTranscript() {
        throw new Error("Transcript upload must not begin after shutdown");
      },
      async finishTranscript() {
        throw new Error("Transcript sealing must not begin after shutdown");
      },
      async uploadArtifact() {
        return { ok: true };
      },
    },
  });
  try {
    const ticking = runtime.tick();
    await entered;
    const stopping = runtime.stop();
    releaseAcknowledgment();
    await Promise.all([ticking, stopping]);
    const db = openDatabase(join(root, "executions.db"));
    try {
      expect(
        db.query<{ count: number }, []>("SELECT count(*) AS count FROM execution").get()!.count,
      ).toBe(0);
    } finally {
      db.close();
    }
    expect(calls).toEqual(["ack:cancel"]);
  } finally {
    releaseAcknowledgment();
    releaseBrokerStop();
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const failure of ["hung", "rejected"] as const)
  test(`a ${failure} stop holds capacity and heartbeat ownership across restart until termination`, async () => {
    const root = mkdtempSync(join(tmpdir(), "paws-runtime-stuck-"));
    const now = Date.now();
    const paired = {
      phase: "paired" as const,
      runnerId: "runner",
      workspaceId: "workspace",
      fingerprint: "fixture",
      expiresAt: now + 3_600_000,
    };
    const run = (id: string, runId: string): RunnerCommand => ({
      id,
      type: "task",
      runId,
      itemId: `item-${runId}`,
      generation: 1,
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: now,
      expiresAt: now + 60_000,
      sessionId: "session",
      sessionGeneration: 1,
      taskModeGeneration: 1,
      purpose: "answer",
      profile: { agent: "claude", model: null },
      prompt: "Implement the assigned issue",
    });
    let commands: RunnerCommand[] = [run("first", "run-a")];
    let leased = ["run-a"];
    const calls: string[] = [];
    const spool = {
      root: join(root, "spool"),
      runnerUid: process.getuid!(),
      agentGid: process.getgid!(),
    };
    mkdirSync(spool.root);
    chmodSync(spool.root, 0o750);
    let release!: () => void;
    const termination = new Promise<void>((resolve) => {
      release = resolve;
    });
    let confirmed = false;
    const reports: { runId: string; generation: number }[][] = [];
    const terminations: { runId: string; generation: number; commandId: string }[][] = [];
    const errors: string[] = [];
    const options: Parameters<typeof openRunnerRuntime>[0] = {
      root,
      repositoryRoot: join(root, "repositories"),
      home: root,
      concurrency: 1,
      stopWaitMs: 50,
      cleanupRetryMs: 1,
      onError: (error) => errors.push(error.message),
      spool,
      results: { root: join(root, "results"), agentUid: 1002, resultsGid: 1003 },
      broker: {
        async start() {
          calls.push("start");
          return { alreadyAdmitted: false };
        },
        async stop() {
          if (confirmed) return;
          if (failure === "rejected") throw new Error("stop rejected");
          await termination;
        },
      },
      daemon: {
        ...acceptedBundles(),
        status: () => paired,
        async heartbeat(_skills, _runtimes, _agents, live, terminated) {
          reports.push([...(live ?? [])]);
          terminations.push([...(terminated ?? [])]);
          return {
            leases: leased.map((runId) => ({ runId, generation: 1, expiresAt: now + 60_000 })),
            fenced: [],
          };
        },
        async pollCommands() {
          return { commands, rejected: [], deniedRepositories: [] };
        },
        pendingCommands: () => commands,
        async acknowledgeCommand(id) {
          calls.push(`ack:${id}`);
        },
        async issueRunGrant() {
          return { token: Buffer.alloc(32, 1).toString("base64url"), expiresAt: now + 60_000 };
        },
        async sendEvent() {
          return { duplicate: false };
        },
        async answers() {
          return { answers: [] };
        },
        async postResult() {
          return { duplicate: false };
        },
        async repositoryCredential() {
          throw new Error("unused");
        },
        async renewCertificate() {
          return paired;
        },
        async uploadTranscript() {
          throw new Error("unused");
        },
        async finishTranscript() {
          throw new Error("unused");
        },
        async uploadArtifact() {
          return { ok: true };
        },
      },
    };
    let runtime = await openRunnerRuntime(options);
    try {
      await runtime.tick();
      await waitFor(() => calls.includes("start"));
      expect(calls).toContain("ack:first");
      expect(calls.filter((call) => call === "start")).toHaveLength(1);
      commands = [
        {
          id: "cancel-first",
          type: "cancel",
          runId: "run-a",
          generation: 1,
          runnerId: "runner",
          workspaceId: "workspace",
          issuedAt: now,
          expiresAt: now + 60_000,
        },
        run("second", "run-b"),
      ];
      leased = ["run-b"];
      await runtime.tick();
      await runtime.tick();
      expect(calls).toContain("ack:cancel-first");
      expect(calls).not.toContain("ack:second");
      expect(reports.at(-1)).toContainEqual({ runId: "run-a", generation: 1 });
      expect(terminations.at(-1)).toEqual([]);
      expect(runtime.status().active?.phase).toBe("cleaning");
      await runtime.stop();
      runtime = await openRunnerRuntime(options);
      await runtime.tick();
      expect(calls).toContain("ack:cancel-first");
      expect(calls).not.toContain("ack:second");
      expect(reports.at(-1)).toContainEqual({ runId: "run-a", generation: 1 });
      confirmed = true;
      release();
      await waitFor(async () => {
        if (!calls.includes("ack:second")) await runtime.tick();
        return calls.includes("ack:second");
      });
      expect(calls).toContain("ack:second");
      await waitFor(() => calls.filter((call) => call === "start").length >= 2);
      expect(calls.filter((call) => call === "start")).toHaveLength(2);
      await runtime.tick();
      expect(terminations.at(-1)).toContainEqual({
        runId: "run-a",
        generation: 1,
        commandId: "first",
      });
      expect(
        errors.some((message) => message.includes("Paws recovers the run from its branch")),
      ).toBe(true);
      const db = openDatabase(join(root, "executions.db"));
      try {
        expect(
          db
            .query<{ phase: string }, []>("SELECT phase FROM execution WHERE command_id='first'")
            .get()?.phase,
        ).toBe("interrupted");
      } finally {
        db.close();
      }
    } finally {
      confirmed = true;
      release();
      await runtime.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

test("command rejections are reported once", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-runtime-denied-"));
  const now = Date.now();
  const paired = {
    phase: "paired" as const,
    runnerId: "runner",
    workspaceId: "workspace",
    fingerprint: "fixture",
    expiresAt: now + 3_600_000,
  };
  const errors: string[] = [];
  const runtime = await openRunnerRuntime({
    root,
    repositoryRoot: join(root, "repositories"),
    home: root,
    spool: { root: join(root, "spool"), runnerUid: 1001, agentGid: 1002 },
    results: { root: join(root, "results"), agentUid: 1002, resultsGid: 1003 },
    onError: (error) => errors.push(error.message),
    broker: {
      async start() {
        return { alreadyAdmitted: false };
      },
      async stop() {},
    },
    daemon: {
      ...acceptedBundles(),
      status: () => paired,
      async heartbeat() {
        return { leases: [], fenced: [] };
      },
      async pollCommands() {
        return {
          commands: [],
          rejected: ["repository_denied" as const, "unsupported_closeout_checks" as const],
          deniedRepositories: ["fixture/denied"],
        };
      },
      pendingCommands: () => [],
      async acknowledgeCommand() {},
      async issueRunGrant() {
        throw new Error("unused");
      },
      async sendEvent() {
        return { duplicate: false };
      },
      async answers() {
        return { answers: [] };
      },
      async postResult() {
        return { duplicate: false };
      },
      async repositoryCredential() {
        throw new Error("unused");
      },
      async renewCertificate() {
        return paired;
      },
      async uploadTranscript() {
        throw new Error("unused");
      },
      async finishTranscript() {
        throw new Error("unused");
      },
      async uploadArtifact() {
        return { ok: true };
      },
    },
  });
  try {
    await runtime.tick();
    await runtime.tick();
    expect(errors).toEqual([
      'Runner refused a run command. closeoutChecks only accepts "full".',
      "Runner refused a run for fixture/denied. Add it to allowedRepositories in the runner config.",
    ]);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("lowering concurrency or falling below the minimum version holds back new work and lets running work continue", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-runtime-concurrency-"));
  const now = Date.now();
  const paired = {
    phase: "paired" as const,
    runnerId: "runner",
    workspaceId: "workspace",
    fingerprint: "fixture",
    expiresAt: now + 3_600_000,
  };
  const run = (id: string, runId: string): RunnerCommand => ({
    id,
    type: "run",
    runId,
    itemId: `item-${runId}`,
    generation: 1,
    runnerId: "runner",
    workspaceId: "workspace",
    issuedAt: now,
    expiresAt: now + 60_000,
    repository: {
      owner: "fixture",
      repo: "repository",
      remoteUrl: "https://github.com/fixture/repository.git",
      baseSha: "a".repeat(40),
    },
    profile: { agent: "claude", model: null },
    prompt: "Implement the assigned issue",
  });
  let limit = 2;
  let behind = false;
  let commands: RunnerCommand[] = [run("first", "run-a"), run("second", "run-b")];
  const calls: string[] = [];
  const runtime = await openRunnerRuntime({
    root,
    repositoryRoot: join(root, "repositories"),
    home: root,
    concurrency: () => limit,
    stopWaitMs: 50,
    spool: { root: join(root, "spool"), runnerUid: 1001, agentGid: 1002 },
    results: { root: join(root, "results"), agentUid: 1002, resultsGid: 1003 },
    broker: {
      async start() {
        return { alreadyAdmitted: false };
      },
      async stop(id) {
        calls.push(`stop:${id}`);
      },
    },
    daemon: {
      ...acceptedBundles(),
      status: () => paired,
      belowMinimum: () => behind,
      async heartbeat() {
        return {
          leases: commands.map((command) => ({
            runId: (command as { runId: string }).runId,
            generation: 1,
            expiresAt: now + 60_000,
          })),
          fenced: [],
        };
      },
      async pollCommands() {
        return { commands, rejected: [], deniedRepositories: [] };
      },
      pendingCommands: () => commands,
      async acknowledgeCommand(id) {
        calls.push(`ack:${id}`);
      },
      async issueRunGrant() {
        return { token: Buffer.alloc(32, 1).toString("base64url"), expiresAt: now + 60_000 };
      },
      async sendEvent() {
        return { duplicate: false };
      },
      async answers() {
        return { answers: [] };
      },
      async postResult() {
        return { duplicate: false };
      },
      async repositoryCredential() {
        throw new Error("unused");
      },
      async renewCertificate() {
        return paired;
      },
      async uploadTranscript() {
        throw new Error("unused");
      },
      async finishTranscript() {
        throw new Error("unused");
      },
      async uploadArtifact() {
        return { ok: true };
      },
    },
  });
  try {
    await runtime.tick();
    expect(calls).toEqual(["ack:first", "ack:second"]);
    limit = 1;
    commands = [...commands, run("third", "run-c")];
    await runtime.tick();
    await runtime.tick();
    expect(calls).toEqual(["ack:first", "ack:second"]);
    behind = true;
    limit = 3;
    await runtime.tick();
    expect(calls).toEqual(["ack:first", "ack:second"]);
    behind = false;
    await runtime.tick();
    expect(calls).toEqual(["ack:first", "ack:second", "ack:third"]);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an execution an older release ended is confirmed only after the broker stops it", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-runtime-historical-"));
  const now = Date.now();
  const paired = {
    phase: "paired" as const,
    runnerId: "runner",
    workspaceId: "workspace",
    fingerprint: "fixture",
    expiresAt: now + 3_600_000,
  };
  const historical: RunnerCommand = {
    id: "old-work",
    type: "task",
    runId: "old-run",
    itemId: "item-old",
    generation: 1,
    runnerId: "runner",
    workspaceId: "workspace",
    issuedAt: now,
    expiresAt: now + 60_000,
    sessionId: "session",
    sessionGeneration: 1,
    taskModeGeneration: 1,
    purpose: "answer",
    profile: { agent: "claude", model: null },
    prompt: "Answer",
  };
  const seeded = openExecutionJournal(root);
  seeded.phase(seeded.admit(historical, now)!.id, "interrupted");
  seeded.close();
  let release!: () => void;
  const stopped = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stops: string[] = [];
  let pending: RunnerCommand[] = [
    {
      id: "late-cancel",
      type: "cancel",
      runId: "old-run",
      generation: 1,
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: now,
      expiresAt: now + 60_000,
    },
  ];
  const reports: { runId: string; generation: number }[][] = [];
  const terminations: { runId: string; generation: number; commandId: string }[][] = [];
  const runtime = await openRunnerRuntime({
    root,
    repositoryRoot: join(root, "repositories"),
    home: root,
    spool: { root: join(root, "spool"), runnerUid: 1001, agentGid: 1002 },
    results: { root: join(root, "results"), agentUid: 1002, resultsGid: 1003 },
    broker: {
      async start() {
        throw new Error("unused");
      },
      async stop(id) {
        stops.push(id);
        await stopped;
      },
    },
    daemon: {
      ...acceptedBundles(),
      status: () => paired,
      async heartbeat(_skills, _runtimes, _agents, live, terminated) {
        reports.push([...(live ?? [])]);
        terminations.push([...(terminated ?? [])]);
        return { leases: [], fenced: [], terminated: [...(terminated ?? [])] };
      },
      async pollCommands() {
        return { commands: pending, rejected: [], deniedRepositories: [] };
      },
      pendingCommands: () => pending,
      async acknowledgeCommand(id) {
        pending = pending.filter((command) => command.id !== id);
      },
      async issueRunGrant() {
        throw new Error("unused");
      },
      async sendEvent() {
        return { duplicate: false };
      },
      async answers() {
        return { answers: [] };
      },
      async postResult() {
        throw new Error("A historical execution must not report a new result");
      },
      async repositoryCredential() {
        throw new Error("unused");
      },
      async renewCertificate() {
        return paired;
      },
      async uploadTranscript() {
        throw new Error("unused");
      },
      async finishTranscript() {
        throw new Error("unused");
      },
      async uploadArtifact() {
        return { ok: true };
      },
    },
  });
  try {
    await runtime.tick();
    await runtime.tick();
    expect(pending).toEqual([]);
    expect(stops).toHaveLength(1);
    expect(reports.at(-1)).toEqual([]);
    expect(terminations.at(-1)).toEqual([]);
    release();
    await waitFor(async () => {
      await runtime.tick();
      return terminations.at(-1)?.length;
    });
    expect(terminations.at(-1)).toEqual([
      { runId: "old-run", generation: 1, commandId: "old-work" },
    ]);
    await runtime.tick();
    expect(terminations.at(-1)).toEqual([]);
  } finally {
    release();
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const outcome of ["renewed", "expired", "refused"] as const)
  test(`a running turn across signed expiry is ${outcome}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "paws-runtime-grace-"));
    let now = Date.now();
    const issued = now;
    let link: "up" | "timeout" | "refused" = "up";
    const paired = {
      phase: "paired" as const,
      runnerId: "runner",
      workspaceId: "workspace",
      fingerprint: "fixture",
      expiresAt: now + 3_600_000,
    };
    const run = (id: string, runId: string): RunnerCommand => ({
      id,
      type: "task",
      runId,
      itemId: `item-${runId}`,
      generation: 1,
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: now,
      expiresAt: now + 60_000,
      sessionId: "session",
      sessionGeneration: 1,
      taskModeGeneration: 1,
      purpose: "answer",
      profile: { agent: "claude", model: null },
      prompt: "Implement the assigned issue",
    });
    const git = async (...args: string[]) => {
      const proc = Bun.spawnSync(["git", ...args]);
      if (proc.exitCode) throw new Error(proc.stderr.toString());
      return proc.stdout.toString().trim();
    };
    const source = join(root, "source");
    await git("init", source);
    await git(
      "-C",
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    );
    const sha = await git("-C", source, "rev-parse", "HEAD");
    const review = {
      ...run("first", "run-a"),
      type: "review",
      repository: {
        owner: "fixture",
        repo: "repository",
        remoteUrl: "https://github.com/fixture/repository.git",
        baseSha: sha,
      },
    };
    delete (review as Record<string, unknown>).sessionId;
    delete (review as Record<string, unknown>).sessionGeneration;
    delete (review as Record<string, unknown>).taskModeGeneration;
    delete (review as Record<string, unknown>).purpose;
    let commands: RunnerCommand[] = [review as RunnerCommand];
    let leased = ["run-a"];
    const calls: string[] = [];
    const spool = {
      root: join(root, "spool"),
      runnerUid: process.getuid!(),
      agentGid: process.getgid!(),
    };
    mkdirSync(spool.root);
    chmodSync(spool.root, 0o750);
    const reports: { runId: string; generation: number }[][] = [];
    const terminations: { runId: string; generation: number; commandId: string }[][] = [];
    const errors: string[] = [];
    const options: Parameters<typeof openRunnerRuntime>[0] = {
      root,
      repositoryRoot: join(root, "repositories"),
      home: root,
      concurrency: 1,
      networkGit: async (input) => {
        if (input.operation === "clone") await git("clone", "--mirror", source, input.dest!);
        else await git("--git-dir", input.dest!, "fetch", source);
      },
      now: () => now,
      monotonic: () => now - issued,
      stopWaitMs: 50,
      cleanupRetryMs: 1,
      onError: (error) => errors.push(error.message),
      spool,
      results: { root: join(root, "results"), agentUid: 1002, resultsGid: 1003 },
      broker: {
        async start() {
          calls.push("start");
          return { alreadyAdmitted: false };
        },
        async stop() {
          calls.push("stop");
        },
      },
      daemon: {
        ...acceptedBundles(),
        status: () => paired,
        async heartbeat(_skills, _runtimes, _agents, live, terminated) {
          if (link === "timeout") throw new Error("control plane timed out");
          reports.push([...(live ?? [])]);
          terminations.push([...(terminated ?? [])]);
          return {
            leases: (link === "refused" ? [] : leased).map((runId) => ({
              runId,
              generation: 1,
              expiresAt: now + 60_000,
            })),
            fenced: [],
          };
        },
        async pollCommands() {
          return { commands, rejected: [], deniedRepositories: [] };
        },
        pendingCommands: () => commands,
        async acknowledgeCommand(id) {
          calls.push(`ack:${id}`);
        },
        async issueRunGrant() {
          return { token: Buffer.alloc(32, 1).toString("base64url"), expiresAt: now + 60_000 };
        },
        async sendEvent() {
          return { duplicate: false };
        },
        async answers() {
          return { answers: [] };
        },
        async postResult() {
          return { duplicate: false };
        },
        async repositoryCredential() {
          return {
            token: "fixture",
            expiresAt: now + 60_000,
            remoteUrl: "https://github.com/fixture/repository.git",
            branch: null,
          };
        },
        async renewCertificate() {
          return paired;
        },
        async uploadTranscript() {
          throw new Error("unused");
        },
        async finishTranscript() {
          throw new Error("unused");
        },
        async uploadArtifact() {
          return { ok: true };
        },
      },
    };
    const runtime = await openWithWatchdog(options);
    try {
      await waitFor(
        async () => {
          await runtime.tick();
          return calls.includes("start");
        },
        { timeoutMs: 20_000, observe: () => ({ calls, errors }) },
      );
      expect(errors).toEqual([]);
      expect(calls).toContain("start");
      link = "timeout";
      now += 59_000;
      await runtime.tick();
      now += 2_000;
      await runtime.tick();
      expect(calls).not.toContain("stop");
      if (outcome === "expired") now = issued + 360_001;
      else link = outcome === "refused" ? "refused" : "up";
      await runtime.tick();
      runtime.watchdog();
      if (outcome === "renewed") expect(calls).not.toContain("stop");
      else {
        await waitFor(() => calls.includes("stop"));
        expect(calls).toContain("stop");
      }
    } finally {
      await runtime.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
