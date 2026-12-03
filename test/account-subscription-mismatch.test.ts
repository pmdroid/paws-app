import { afterEach, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import { alertKind, readAlerts } from "../src/alerts";
import {
  bindAgentAccount,
  createAgentAccount,
  recordAccountObservation,
  recordAccountSubscriptionUsageSteps,
  type Db,
  type Q,
} from "../src/db";
import { bindingReadinessSteps, eligibleRunnersSteps } from "../src/runner-placement";
import { pgliteServer, tempStore } from "./pglite";
import { currentRunnerHost, sealedCredentialSecret } from "./pglite-fixtures";

const NOW = 1_796_000_000_000;
const A = 1_796_752_800_000;
const B = 1_796_673_600_000;
const NAMES = { R1: "agentbox", R2: "hetzner-01", R3: "hetzner-02" } as const;
type RunnerId = keyof typeof NAMES;
const write = (db: Db, query: (q: Q) => PromiseLike<unknown>) => db.run((q) => q.exec(query(q)));
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function fixture(runners: RunnerId[]) {
  const { db, close } = process.env.PAWS_TEST_DATABASE_URL
    ? await pgliteServer().then(({ store, close: closeServer }) => ({
        db: store,
        close: closeServer,
      }))
    : await tempStore();
  closers.push(close);
  await write(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "W1", linearOrganizationId: "org-W1", name: "W1", createdAt: NOW }),
  );
  await write(db, (q) =>
    q.orm.insert(q.t.workspaceUser).values({
      id: "U1",
      linearUserId: "linear-U1",
      name: "Owner",
      email: "owner@example.test",
    }),
  );
  await write(db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      workspaceId: "W1",
      userId: "U1",
      role: "admin",
      source: "manual",
      active: 1,
      checkedAt: NOW,
    }),
  );
  for (const id of runners) {
    await write(db, (q) =>
      q.orm.insert(q.t.runner).values({
        id,
        workspaceId: "W1",
        ownerUserId: "U1",
        name: NAMES[id],
        status: "active",
        createdAt: NOW,
        lastSeenAt: NOW,
      }),
    );
    await write(db, (q) => currentRunnerHost(q, id, NOW));
  }
  const account = await createAgentAccount(db, {
    ownerUserId: "U1",
    workspaceId: "W1",
    agent: "claude",
    label: "main",
    now: NOW,
  });
  await write(db, (q) =>
    q.orm.insert(q.t.agentAccountCredential).values({
      accountId: account.id,
      agent: "claude",
      ciphertext: "",
      version: 1,
      updatedAt: NOW,
    }),
  );
  await write(db, sealedCredentialSecret(account.id, NOW));
  const bindings: Partial<Record<RunnerId, string>> = {};
  for (const [index, runnerId] of runners.entries())
    bindings[runnerId] = (
      await bindAgentAccount(db, {
        userId: "U1",
        workspaceId: "W1",
        accountId: account.id,
        runnerId,
        now: NOW + index,
      })
    ).id;
  const report = (runnerId: RunnerId, weekly: number | null, at = NOW) =>
    db.transaction(function* (q) {
      yield* recordAccountSubscriptionUsageSteps(q, {
        runnerId,
        agent: "claude",
        limits: [
          { window: "5-hour", usedPercent: 9, resetsAt: at + 3_600_000 },
          { window: "Weekly", usedPercent: 54, resetsAt: weekly },
        ],
        observedAt: at,
      });
    });
  const readiness = (runnerId: RunnerId, at = NOW) =>
    db.run((q) => bindingReadinessSteps(q, { bindingId: bindings[runnerId]!, now: at }));
  const mismatches = async (at = NOW) =>
    (await readAlerts(db, at)).filter(
      ({ id }) => alertKind(id) === "account_subscription_mismatch",
    );
  return {
    db,
    account,
    bindings: bindings as Record<RunnerId, string>,
    report,
    readiness,
    mismatches,
  };
}

test("a runner on a different subscription is refused, alerted and paused on its own until it matches", async () => {
  const { db, account, bindings, report, readiness, mismatches } = await fixture([
    "R1",
    "R2",
    "R3",
  ]);
  await report("R1", A);
  await report("R2", A + 30 * 60_000);
  await report("R3", B);
  expect(await readiness("R3")).toEqual({
    ready: false,
    reason: "subscription-mismatch",
    until: null,
  });
  for (const runnerId of ["R1", "R2"] as const)
    expect(await readiness(runnerId)).toMatchObject({ ready: true });
  const eligible = await db.run((q) =>
    eligibleRunnersSteps(q, {
      workspaceId: "W1",
      teamId: "T1",
      ownerUserId: "U1",
      agent: "claude",
      purpose: "work",
      now: NOW,
    }),
  );
  expect(eligible.map((runner) => [runner.id, runner.eligible])).toEqual([
    ["R1", true],
    ["R2", true],
    ["R3", false],
  ]);
  expect(await mismatches()).toEqual([
    {
      id: `account_subscription_mismatch:${account.id}:R3`,
      severity: "warning",
      title:
        "Claude on hetzner-02 is signed in to a different subscription than agentbox, hetzner-01",
      detail: "Sign in on hetzner-02 with the same Claude login.",
      since: NOW,
    },
  ]);

  await recordAccountObservation(db, {
    bindingId: bindings.R3,
    source: "result",
    sourceId: "cmd-5h",
    observedAt: NOW + 1,
    now: NOW + 1,
    state: "exhausted",
    resetsAt: NOW + 3_600_000,
  });
  for (const runnerId of ["R1", "R2"] as const)
    expect(await readiness(runnerId, NOW + 2)).toMatchObject({ ready: true });

  await report("R3", A - 10 * 60_000, NOW + 3);
  expect(await readiness("R3", NOW + 3)).toMatchObject({ ready: true });
  expect(await mismatches(NOW + 3)).toEqual([]);
});

test("with two runners on different subscriptions the binding created later is marked", async () => {
  const { report, readiness, mismatches } = await fixture(["R1", "R2"]);
  await Promise.all([report("R2", B), report("R1", A)]);
  expect(await readiness("R1")).toMatchObject({ ready: true });
  expect(await readiness("R2")).toEqual({
    ready: false,
    reason: "subscription-mismatch",
    until: null,
  });
  expect((await mismatches()).map(({ title }) => title)).toEqual([
    "Claude on hetzner-01 is signed in to a different subscription than agentbox",
  ]);

  await report("R2", null, NOW + 1);
  await report("R1", A, NOW + 2);
  expect(await readiness("R2", NOW + 2)).toMatchObject({ reason: "subscription-mismatch" });
  await report("R2", NOW, NOW + 3);
  expect(await mismatches(NOW + 3)).toHaveLength(1);
  await report("R1", NOW, NOW + 4);
  await report("R2", B, NOW + 5);
  expect(await readiness("R2", NOW + 5)).toMatchObject({ reason: "subscription-mismatch" });
  await report("R1", B, NOW + 6);
  expect(await readiness("R2", NOW + 6)).toMatchObject({ ready: true });
  expect(await mismatches(NOW + 6)).toEqual([]);
});

test("expired resets and revoked runners don't vote, and a minority's account cooldown moves to its binding", async () => {
  const { db, bindings, report, readiness } = await fixture(["R1", "R2", "R3"]);
  await recordAccountObservation(db, {
    bindingId: bindings.R3,
    source: "result",
    sourceId: "cmd-b",
    observedAt: NOW,
    now: NOW,
    state: "exhausted",
    resetsAt: NOW + 3_600_000,
  });
  expect(await readiness("R1")).toMatchObject({ ready: false, reason: "exhausted" });
  await report("R1", NOW - 1);
  await report("R2", NOW - 1);
  await report("R3", B);
  expect(await readiness("R3")).toMatchObject({ ready: false, reason: "exhausted" });
  await report("R1", A);
  await report("R2", A);
  expect(await readiness("R1")).toMatchObject({ ready: true });
  expect(await readiness("R3")).toMatchObject({ ready: false, reason: "subscription-mismatch" });
  await write(db, (q) =>
    q.orm
      .update(q.t.runner)
      .set({ status: "revoked", revokedAt: NOW })
      .where(inArray(q.t.runner.id, ["R1", "R2"])),
  );
  await report("R3", B);
  expect(await readiness("R3")).toMatchObject({ ready: true });
});

test("revoking a runner can make the previous minority win a tie", async () => {
  const { db, report, readiness, mismatches } = await fixture(["R1", "R2", "R3"]);
  await report("R1", B);
  await report("R2", A);
  await report("R3", A);
  expect(await readiness("R1")).toMatchObject({ reason: "subscription-mismatch" });

  await write(db, (q) =>
    q.orm
      .update(q.t.runner)
      .set({ status: "revoked", revokedAt: NOW + 1 })
      .where(inArray(q.t.runner.id, ["R3"])),
  );
  await report("R2", A, NOW + 2);
  expect(await readiness("R1", NOW + 2)).toMatchObject({ ready: true });
  expect(await readiness("R2", NOW + 2)).toMatchObject({ reason: "subscription-mismatch" });
  expect((await mismatches(NOW + 2)).map(({ title }) => title)).toEqual([
    "Claude on hetzner-01 is signed in to a different subscription than agentbox",
  ]);
});
