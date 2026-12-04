import { boundResultSubmissions } from "./bound-runner-account";
import { boundHeartbeat } from "./bound-runner-account";
import { boundPlacementAccounts } from "./bound-runner-account";
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { RunnerCapacityWait } from "../src/core";
import {
  INSTANCE_DEAD_MS,
  RUNNER_RESERVATION_MS,
  heartbeatInstance,
  openPawsStore,
  releaseRunnerReservation,
  renewRunnerReservationSteps,
  reserveRunnerSlot,
  runnerReservationHolderSteps,
  stopInstance,
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  type Db,
} from "../src/db";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { createRunnerPlacement } from "../src/runner-placement";
import type { RunnerCommand } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { seed } from "./pglite-fixtures";
import { pgliteServer, tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function holders(db: Db): Promise<string[]> {
  const rows = await db.run((q) =>
    q.all(
      q.orm.select({ instanceId: q.t.runnerReservation.instanceId }).from(q.t.runnerReservation),
    ),
  );
  return rows.map((row) => row.instanceId);
}

async function replicas() {
  const root = mkdtempSync(join(tmpdir(), "paws-reservation-replicas-"));
  roots.push(root);
  const server = process.env.PAWS_TEST_DATABASE_URL ? await pgliteServer() : undefined;
  const { db, close } = server ? { db: server.store, close: server.close } : await tempStore();
  const replica = server && (await openPawsStore({ url: server.url, pgliteDir: "" }));
  const clock = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "acme-owner",
    name: "Acme Owner",
    email: "owner@acme.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "acme",
    name: "Acme",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "acme", clock)),
    now: clock,
  });
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: workspace.id, repository: "acme/fixture", teamId: "acme-team" }),
  );
  const issuer = join(root, "issuer");
  const control = createRunnerControl({
    store: db,
    authority: await initializeRunnerAuthority(issuer),
    disconnect() {},
  });
  const owner = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: clock,
    teamIds: [],
  };
  const enrollment = { name: "acme-box", csr: (await createRunnerKey(join(root, "box"))).csr };
  const { runnerId } = await control.enroll({
    ...enrollment,
    token: (await control.createEnrollment(owner, enrollment)).token,
  });
  await seed(
    db,
    (q) => q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
    (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId, agent: "claude" }),
    (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId, capacity: 1 }),
  );

  const privateKey = generateKeyPairSync("ed25519").privateKey;
  await boundPlacementAccounts(db);
  const instance = async (store: Db) => {
    const instanceId = await runnerFixtureInstance(store, clock);
    const work = createRunnerWork({
      store,
      keyId: "acme",
      privateKey,
      eventKey: Buffer.alloc(32, 7),
      now: () => clock,
    });
    boundHeartbeat(store, work);
    const health = createRunnerHealth({ store, work });
    const results = createRunnerResults({ store, work });
    boundResultSubmissions(store, results, health);
    const backend = createRemoteAgentRunner({
      store,
      work,
      results,
      health,
      now: () => clock,
      pollIntervalMs: 5,
      instanceId,
      placement: createRunnerPlacement({ store, now: () => clock }),
      async fetchCandidate() {
        throw new Error("This fixture does not return a candidate");
      },
    });
    return { work, backend, instanceId };
  };
  const first = await instance(db);
  const second = await instance(replica?.store ?? db);
  await first.work.heartbeat(runnerId, 1);

  let sequence = 0;
  const item = async () => {
    const id = `acme-${++sequence}`;
    const sessionId = `acme-session-${sequence}`;
    const record = await insertQueuedItem(db, { id, now: clock, sessionKey: sessionId });
    const { run } = await beginImplementRun(db, id, clock);
    await recordLinearInstallation(db, {
      organizationId: "acme",
      oauthClientId: "acme-app",
      appUserId: "acme-app-user",
      sessionId,
      teamId: "acme-team",
      observedAtMs: clock,
    });
    await bindLinearSessionTask(db, sessionId, record.delegationId, {
      actorId: "acme-owner",
    });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ ownerUserId: userId }).where(eq(q.t.workItem.id, id)),
    );
    await bindWorkItemRepository(db, id, {
      owner: "acme",
      repo: "fixture",
      remoteUrl: "https://github.com/acme/fixture.git",
    });
    return { id, runId: run.id };
  };
  const prepare = (
    on: Awaited<ReturnType<typeof instance>>,
    target: Awaited<ReturnType<typeof item>>,
    signal: AbortSignal,
  ) => {
    const worktreePath = join(root, target.id);
    mkdirSync(worktreePath, { recursive: true });
    return on.backend.forItem(target.id)({
      profile: { agent: "claude", model: "model" },
      role: "implementer",
      itemId: target.id,
      runId: target.runId,
      prompt: "Prepare acme",
      worktreePath,
      pawsRoot: root,
      prepareOnly: true,
      signal,
      async networkGit() {
        throw new Error("Preparation does not reach Git");
      },
    });
  };
  const probes = async () =>
    (await first.work.commands(runnerId))
      .map(
        (envelope) =>
          JSON.parse(Buffer.from(envelope.payload, "base64url").toString()) as RunnerCommand,
      )
      .filter((command) => command.type === "probe");
  return {
    db,
    runnerId,
    other: replica?.store ?? db,
    first,
    second,
    item,
    prepare,
    probes,
    now: () => clock,
    async close() {
      await replica?.close();
      await close();
    },
  };
}

test("two instances placing on a one-slot runner at once: only one wins", async () => {
  const fixture = await replicas();
  const stop = new AbortController();
  try {
    const first = await fixture.item();
    const second = await fixture.item();
    const attempts = [
      fixture.prepare(fixture.first, first, stop.signal),
      fixture.prepare(fixture.second, second, stop.signal),
    ];
    try {
      await expect(Promise.race(attempts)).rejects.toBeInstanceOf(RunnerCapacityWait);
      await waitFor(async () => (await fixture.probes()).length === 1);
      expect(await holders(fixture.db)).toHaveLength(1);
    } finally {
      stop.abort();
      await Promise.allSettled(attempts);
    }
    expect(await holders(fixture.db)).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("renewal keeps a live reservation exclusive and concurrent takeover fences the old owner", async () => {
  const { db, other, runnerId, first, second, item, close, now } = await replicas();
  try {
    const { runId } = await item();
    const third = await runnerFixtureInstance(other, now());
    let at = now();
    const claim = (store: Db, instanceId: string) =>
      reserveRunnerSlot(store, { runId, runnerId, instanceId, now: at });
    const renew = () => db.run((q) => renewRunnerReservationSteps(q, runId, first.instanceId, at));
    expect(await claim(db, first.instanceId)).toBe(true);
    for (let elapsed = 0; elapsed <= RUNNER_RESERVATION_MS; elapsed += 30_000) {
      at += 30_000;
      await heartbeatInstance(db, first.instanceId, at);
      await heartbeatInstance(other, second.instanceId, at);
      expect(await renew()).toBe(true);
      expect(await claim(other, second.instanceId)).toBe(false);
    }
    await heartbeatInstance(other, third, at);
    await stopInstance(db, first.instanceId, at);
    const winners = await Promise.all([claim(other, second.instanceId), claim(db, third)]);
    expect(winners.filter(Boolean)).toHaveLength(1);
    expect(await renew()).toBe(false);
    await releaseRunnerReservation(db, runId, first.instanceId);
    expect(await holders(db)).toEqual([winners[0] ? second.instanceId : third]);
  } finally {
    await close();
  }
});

test("abandoned-claim cleanup preserves an owner that heartbeats and renews after the liveness read", async () => {
  const { db, other, runnerId, first, second, item, close, now } = await replicas();
  try {
    const { runId } = await item();
    const at = now() + INSTANCE_DEAD_MS;
    expect(
      await reserveRunnerSlot(db, { runId, runnerId, instanceId: first.instanceId, now: now() }),
    ).toBe(true);
    const holder = await other.run(function* (q) {
      let reads = 0;
      return yield* runnerReservationHolderSteps(
        {
          ...q,
          *all(query) {
            const rows = yield* q.all(query);
            if (++reads === 2) {
              yield* q.exec(
                (async () => {
                  await heartbeatInstance(db, first.instanceId, at);
                  expect(
                    await db.run((owner) =>
                      renewRunnerReservationSteps(owner, runId, first.instanceId, at),
                    ),
                  ).toBe(true);
                })(),
              );
            }
            return rows;
          },
        },
        runId,
        at,
        second.instanceId,
      );
    });
    expect(holder).toBe(first.instanceId);
  } finally {
    await close();
  }
});
