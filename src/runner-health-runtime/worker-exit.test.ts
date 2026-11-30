import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerBrokerClient } from "../runner-execution";
import type { RunnerCommand } from "../runner-protocol";
import { openRunnerHealthRuntime } from ".";

type Helper = Extract<RunnerCommand, { type: "helper" }>;

function helper(now: number): Helper {
  return {
    id: randomUUID(),
    type: "helper",
    runnerId: "runner",
    workspaceId: "workspace",
    issuedAt: now,
    expiresAt: now + 180_000,
    sessionId: "slack-1",
    sessionGeneration: 1,
    purpose: "slack_reply",
    profile: { agent: "claude", model: null },
    prompt: "Which issue covers the acme checkout?",
    slack: {
      requestId: "slack-1",
      teamId: "T0ACME",
      channelId: "C0GENERAL",
      threadTs: "1795053091.151000",
      memberUserId: "member",
      installGeneration: 1,
    },
  };
}

async function fixture(broker: RunnerBrokerClient) {
  const root = mkdtempSync(join(tmpdir(), "paws-health-worker-exit-"));
  mkdirSync(join(root, "spool"), { mode: 0o750 });
  chmodSync(join(root, "spool"), 0o750);
  mkdirSync(join(root, "results"), { mode: 0o770 });
  chmodSync(join(root, "results"), 0o770);
  chmodSync(root, 0o700);
  const clock = { now: Date.now() };
  const command = helper(clock.now);
  const returned: { commandId: string; executionId: string }[] = [];
  const lease = { unreachable: false };
  const runtime = await openRunnerHealthRuntime({
    root,
    conversations: () => 1,
    now: () => clock.now,
    daemon: {
      status: () => ({
        phase: "paired",
        runnerId: "runner",
        workspaceId: "workspace",
        fingerprint: "fixture",
        expiresAt: clock.now + 3_600_000,
      }),
      pendingCommands: () => [command],
      async pollCommands() {
        return { commands: [], rejected: [], deniedRepositories: [] };
      },
      async pollHelperCommands() {
        return { commands: [command], rejected: [], deniedRepositories: [] };
      },
      async helperLease() {
        if (lease.unreachable) throw new Error("connect ECONNREFUSED");
        return { expiresAt: command.expiresAt };
      },
      async acknowledgeCommand() {},
      async postHelperResult() {
        return { duplicate: false };
      },
      async postHealth() {
        throw new Error("Helpers do not post health");
      },
      async heartbeat() {
        throw new Error("Helpers do not use run heartbeats");
      },
      carriesCredential: (id) => id === command.id && returned.length === 0,
      returnCredentials(commandId, executionId) {
        returned.push({ commandId, executionId });
      },
    },
    spool: { root: join(root, "spool"), runnerUid: process.getuid!(), agentGid: process.getgid!() },
    results: {
      root: join(root, "results"),
      agentUid: process.getuid!(),
      resultsGid: process.getgid!(),
    },
    broker,
  });
  return {
    runtime,
    clock,
    command,
    lease,
    returned,
    async close() {
      await runtime.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

for (const reachable of [true, false])
  test(`a helper worker that exits without a result releases its slot before the command expires${reachable ? "" : " while Paws is unreachable"}`, async () => {
    const stopped: string[] = [];
    let alive = true;
    const harness = await fixture({
      async start() {
        return { alreadyAdmitted: false };
      },
      async stop(id) {
        stopped.push(id);
      },
      alive: () => alive,
    });
    try {
      await harness.runtime.tick();
      const [held] = harness.runtime.status().conversations;
      expect(held).toBeDefined();
      await harness.runtime.tick();
      expect(harness.runtime.status().conversations).toEqual([held!]);
      alive = false;
      harness.lease.unreachable = !reachable;
      await harness.runtime.tick();
      await harness.runtime.tick();
      expect(harness.runtime.status().conversations).toEqual([]);
      expect(stopped).toEqual([held!.executionId]);
      expect(harness.returned).toEqual([
        { commandId: harness.command.id, executionId: held!.executionId },
      ]);
    } finally {
      await harness.close();
    }
  });

test("an interrupted helper returns its credentials and retries a stop that failed", async () => {
  const stops: string[] = [];
  const harness = await fixture({
    async start() {
      return { alreadyAdmitted: false };
    },
    async stop(id) {
      stops.push(id);
      if (stops.length === 1) throw new Error("Runner worker did not exit");
    },
  });
  try {
    await harness.runtime.tick();
    const [held] = harness.runtime.status().conversations;
    expect(held).toBeDefined();
    harness.clock.now = harness.command.expiresAt + 1;
    await harness.runtime.tick().catch(() => undefined);
    await harness.runtime.tick().catch(() => undefined);
    expect(harness.runtime.status().conversations).toEqual([]);
    expect(stops).toEqual([held!.executionId, held!.executionId]);
    expect(harness.returned).toEqual([
      { commandId: harness.command.id, executionId: held!.executionId },
    ]);
  } finally {
    await harness.close();
  }
});
