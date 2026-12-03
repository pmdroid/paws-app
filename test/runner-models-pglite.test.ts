import { beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  agentModelSourcesSteps,
  bindingRunningCountSteps,
  cachedAgentModelsSteps,
  finishAgentModelProbeSteps,
  insertAgentModelProbeSteps,
  lastAgentModelProbeAtSteps,
  newestAgentModelsSteps,
  pendingAgentModelProbesSteps,
  runnerAgentOpenWorkCountSteps,
  runnerHasOpenWorkSteps,
  runnerHealthCommandOutstandingSteps,
  runnerLeaseCutoff,
  runnerNamedBindingsSteps,
  saveAgentModelCatalogSteps,
  storedAgentBindingIdSteps,
  type Db,
  type Q,
} from "../src/db";
import { describeSharedPglite, json, seed } from "./pglite-fixtures";
import { seedRun, seedRunner, seedWork } from "./runner-rows";

const NOW = 1_800_000_000_000;
const OWNER = { runnerId: "box", userId: "owner", agent: "codex" };
const command =
  (id: string, kind: string, expiresAt = NOW + 1_000) =>
  (q: Q) =>
    q.orm.insert(q.t.runnerCommand).values({
      id,
      runnerId: "box",
      kind,
      envelope: {} as string,
      expiresAt,
    });

const helper =
  (id: string, row: { endedAt?: number; result?: unknown; expiresAt?: number }) => (q: Q) =>
    q.orm.insert(q.t.runnerHelper).values({
      id,
      runnerId: "box",
      workspaceId: "acme",
      sessionId: "session",
      sessionGeneration: 1,
      runnerFence: 0,
      envelope: {} as string,
      expiresAt: NOW + 1_000,
      ...row,
    });

const account = (runId: string, bindingId: string) => (q: Q) =>
  q.orm.insert(q.t.runnerCommandAccount).values({
    commandId: runId,
    workspaceId: "acme",
    runnerId: "box",
    agent: "codex",
    accountId: "account",
    bindingId,
    named: 1,
    recordedAt: NOW,
  });

async function seedOwnerMember(db: Db, revokedAt: number | null = null) {
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      workspaceId: "acme",
      userId: "owner",
      role: "owner",
      source: "linear",
      active: 1,
      checkedAt: 0,
      revokedAt,
    }),
  );
}

describeSharedPglite((store) => {
  beforeEach(() => seedRunner(store(), "box", { lastSeenAt: NOW }));

  test("a health command stops occupying the lane once answered, expired or its sign-in ended", async () => {
    const db = store();
    const outstanding = (at = NOW) =>
      db.run((q) => runnerHealthCommandOutstandingSteps(q, "box", at));
    expect(await outstanding()).toBe(false);
    await seed(db, command("run", "run"), command("probe", "probe"));
    expect(await outstanding()).toBe(true);
    expect(await outstanding(NOW + 1_000)).toBe(false);
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerHealthResult).values({
        commandId: "probe",
        runnerId: "box",
        resultJson: "{}",
        receivedAt: NOW,
      }),
    );
    expect(await outstanding()).toBe(false);
    await seed(db, command("sign-in", "login"), (q) =>
      q.orm.insert(q.t.runnerLogin).values({
        id: "sign-in",
        runnerId: "box",
        workspaceId: "acme",
        userId: "owner",
        agent: "codex",
        state: "starting",
        expiresAt: NOW + 1_000,
        updatedAt: NOW,
      }),
    );
    expect(await outstanding()).toBe(true);
    await seed(db, (q) =>
      q.orm
        .update(q.t.runnerLogin)
        .set({ state: "cancelled" })
        .where(eq(q.t.runnerLogin.id, "sign-in")),
    );
    expect(await outstanding()).toBe(false);
  });

  test("model sources need an enabled account bound to the agent and a usable owner", async () => {
    const db = store();
    await seedOwnerMember(db);
    const bound = (agent: string, row: { enabled?: number } = {}) => [
      (q: Q) =>
        q.orm.insert(q.t.agentAccount).values({
          id: `account-${agent}`,
          workspaceId: "acme",
          agent,
          label: agent,
          createdAt: NOW,
          updatedAt: NOW,
          enabled: row.enabled ?? 1,
        }),
      (q: Q) =>
        q.orm.insert(q.t.agentAccountBinding).values({
          id: `binding-${agent}`,
          workspaceId: "acme",
          accountId: `account-${agent}`,
          agent,
          runnerId: "box",
          quotaScope: "unknown",
          createdAt: NOW,
        }),
    ];
    await seed(
      db,
      (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId: "box", agent: "codex" }),
      (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId: "box", agent: "claude" }),
      (q) =>
        q.orm
          .insert(q.t.runnerAgentPolicy)
          .values({ runnerId: "box", agent: "grok", cooldownUntil: NOW + 1 }),
      (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId: "box", agent: "opencode" }),
      ...bound("codex"),
      ...bound("grok"),
      ...bound("claude", { enabled: 0 }),
    );
    const codex = {
      runnerId: "box",
      workspaceId: "acme",
      userId: "owner",
      agent: "codex" as const,
    };
    expect(await db.run((q) => agentModelSourcesSteps(q, NOW))).toEqual([codex]);
    const later = await db.run((q) => agentModelSourcesSteps(q, NOW + 1));
    expect(later.map((source) => source.agent).sort()).toEqual(["codex", "grok"]);
    await db.run(function* (q) {
      yield* q.exec(q.orm.update(q.t.workspaceMember).set({ revokedAt: NOW }));
    });
    expect(await db.run((q) => agentModelSourcesSteps(q, NOW))).toEqual([]);
  });

  test("a catalog entry round-trips as JSON text and is replaced on conflict", async () => {
    const db = store();
    const entry = {
      ...OWNER,
      model: "gpt",
      resultJson: '{"a":1}',
      updatedAt: NOW,
    };
    await db.run(function* (q) {
      yield* saveAgentModelCatalogSteps(q, entry);
      yield* saveAgentModelCatalogSteps(q, {
        ...entry,
        model: "",
        updatedAt: NOW + 2,
      });
    });
    const first = await db.run((q) => cachedAgentModelsSteps(q, OWNER));
    expect(first.map((row) => row.model)).toEqual(["", "gpt"]);
    expect(JSON.parse(first[1]!.resultJson)).toEqual({ a: 1 });
    await db.run((q) =>
      saveAgentModelCatalogSteps(q, {
        ...entry,
        resultJson: '{"a":2}',
        updatedAt: NOW + 5,
      }),
    );
    const second = await db.run((q) => cachedAgentModelsSteps(q, OWNER));
    expect(second.map((row) => [row.model, row.updatedAt])).toEqual([
      ["gpt", NOW + 5],
      ["", NOW + 2],
    ]);
    expect(JSON.parse(second[0]!.resultJson)).toEqual({ a: 2 });
  });

  test("newest catalog rows keep one row per model, and a model row only its effort fields", async () => {
    const db = store();
    await seedRunner(db, "spare", { lastSeenAt: NOW });
    const header = { models: [{ id: "gpt", name: "GPT" }], identity: { model: "gpt" } };
    const probe = { ...header, efforts: [{ id: "high", name: "High" }], effort: null, fast: true };
    await db.run(function* (q) {
      yield* saveAgentModelCatalogSteps(q, {
        ...OWNER,
        model: "",
        resultJson: JSON.stringify(header),
        updatedAt: NOW,
      });
      yield* saveAgentModelCatalogSteps(q, {
        ...OWNER,
        model: "gpt",
        resultJson: JSON.stringify({ ...probe, fast: false }),
        updatedAt: NOW,
      });
      yield* saveAgentModelCatalogSteps(q, {
        ...OWNER,
        runnerId: "spare",
        model: "gpt",
        resultJson: JSON.stringify(probe),
        updatedAt: NOW + 1,
      });
    });
    const rows = await db.run((q) =>
      newestAgentModelsSteps(q, [OWNER, { ...OWNER, runnerId: "spare" }]),
    );
    expect(rows.map((row) => [row.model, row.updatedAt, JSON.parse(row.resultJson)])).toEqual([
      ["", NOW, header],
      ["gpt", NOW + 1, { efforts: probe.efforts, fast: true }],
    ]);
    expect(await db.run((q) => newestAgentModelsSteps(q, []))).toEqual([]);
  });

  test("a probe is pending with its result until finished, and its time is remembered", async () => {
    const db = store();
    await seed(db, command("probe", "probe"));
    await db.run((q) =>
      insertAgentModelProbeSteps(q, {
        ...OWNER,
        commandId: "probe",
        model: "",
        requestedAt: NOW,
      }),
    );
    const pending = () => db.run((q) => pendingAgentModelProbesSteps(q));
    expect(await pending()).toEqual([
      {
        commandId: "probe",
        runnerId: "box",
        userId: "owner",
        agent: "codex",
        model: "",
        resultJson: null,
        expiresAt: NOW + 1_000,
      },
    ]);
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerHealthResult).values({
        commandId: "probe",
        runnerId: "box",
        resultJson: '{"ok":1}',
        receivedAt: NOW,
      }),
    );
    expect((await pending())[0]?.resultJson).toBe('{"ok":1}');
    await db.run((q) => finishAgentModelProbeSteps(q, "probe", NOW + 1));
    expect(await pending()).toEqual([]);
    await seed(db, command("probe-2", "probe"));
    await db.run((q) =>
      insertAgentModelProbeSteps(q, {
        ...OWNER,
        commandId: "probe-2",
        model: "gpt",
        requestedAt: NOW + 7,
      }),
    );
    const last = (model?: string) => db.run((q) => lastAgentModelProbeAtSteps(q, OWNER, model));
    expect(await last()).toBe(NOW + 7);
    expect(await last("")).toBe(NOW);
    expect(await last("gpt")).toBe(NOW + 7);
    expect(await last("unknown")).toBe(0);
  });

  test("a binding is found by id and named bindings skip legacy and removed ones", async () => {
    const db = store();
    const binding =
      (id: string, accountId: string, row: object = {}) =>
      (q: Q) =>
        q.orm.insert(q.t.agentAccountBinding).values({
          id,
          workspaceId: "acme",
          accountId,
          agent: "codex",
          runnerId: "box",
          quotaScope: "unknown",
          createdAt: NOW,
          ...row,
        });
    const agentAccount =
      (id: string, label: string, row: object = {}) =>
      (q: Q) =>
        q.orm.insert(q.t.agentAccount).values({
          id,
          workspaceId: "acme",
          agent: "codex",
          label,
          createdAt: NOW,
          updatedAt: NOW,
          ...row,
        });
    await seed(
      db,
      agentAccount("A", "first"),
      agentAccount("B", "second", { createdAt: NOW + 1, enabled: 0 }),
      agentAccount("gone", "gone", { removedAt: NOW }),
      agentAccount("dropped", "dropped"),
      binding("b-later", "B"),
      binding("b-first", "A"),
      binding("b-removed", "dropped", { removedAt: NOW }),
      binding("b-gone-account", "gone"),
    );
    expect(await db.run((q) => storedAgentBindingIdSteps(q, "b-first"))).toBe("b-first");
    expect(await db.run((q) => storedAgentBindingIdSteps(q, "missing"))).toBeNull();
    expect(await db.run((q) => runnerNamedBindingsSteps(q, "box", "acme"))).toEqual([
      {
        bindingId: "b-first",
        accountId: "A",
        agent: "codex",
        label: "first",
        enabled: 1,
      },
      {
        bindingId: "b-later",
        accountId: "B",
        agent: "codex",
        label: "second",
        enabled: 0,
      },
    ]);
    expect(await db.run((q) => runnerNamedBindingsSteps(q, "box", "other"))).toEqual([]);
  });

  test("work and helpers count against a binding only while they are live", async () => {
    const db = store();
    const leased = runnerLeaseCutoff(NOW) + 1;
    await seedRun(db, "live", "item-1");
    await seedRun(db, "stale", "item-2");
    await seedWork(db, "live", "box", {
      commandId: "live",
      leaseUntil: leased,
    });
    await seedWork(db, "stale", "box", {
      commandId: "stale",
      leaseUntil: leased - 1,
    });
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.agentAccountBinding).values({
          id: "binding",
          workspaceId: "acme",
          accountId: "account",
          agent: "codex",
          runnerId: "box",
          quotaScope: "unknown",
          createdAt: NOW,
        }),
      helper("helper-live", {}),
      helper("helper-ended", { endedAt: NOW }),
      (q) => helper("helper-answered", { result: json(db, { ok: true }) })(q),
      helper("helper-expired", { expiresAt: NOW }),
      account("live", "binding"),
      account("stale", "binding"),
      account("helper-live", "binding"),
      account("helper-ended", "binding"),
      account("helper-answered", "binding"),
      account("helper-expired", "binding"),
    );
    expect(await db.run((q) => bindingRunningCountSteps(q, "binding", NOW))).toBe(2);
    expect(await db.run((q) => bindingRunningCountSteps(q, "other", NOW))).toBe(0);
  });

  test("open work counts per agent within the lease grace", async () => {
    const db = store();
    const leased = runnerLeaseCutoff(NOW) + 1;
    const count = (agent: string, at = NOW) =>
      db.run((q) => runnerAgentOpenWorkCountSteps(q, "box", agent, at));
    await seedRun(db, "live", "item-1");
    await seedRun(db, "ended", "item-2");
    await seedWork(db, "live", "box", {
      commandId: "live",
      leaseUntil: leased,
    });
    await seedWork(db, "ended", "box", {
      commandId: "ended",
      leaseUntil: leased,
      endedAt: NOW,
    });
    expect(await count("codex")).toBe(1);
    expect(await count("claude")).toBe(0);
    expect(await count("codex", NOW + 1)).toBe(0);
  });

  test("a runner has open work while either its work or a helper is live", async () => {
    const db = store();
    const leased = runnerLeaseCutoff(NOW) + 1;
    const busy = (at = NOW) => db.run((q) => runnerHasOpenWorkSteps(q, "box", at));
    expect(await busy()).toBe(false);
    await seedRun(db, "live", "item-1");
    await seedWork(db, "live", "box", {
      commandId: "live",
      leaseUntil: leased,
    });
    expect(await busy()).toBe(true);
    await db.run(function* (q) {
      yield* q.exec(q.orm.update(q.t.runnerWork).set({ endedAt: NOW }));
    });
    expect(await busy()).toBe(false);
    await seed(db, helper("helper", {}));
    expect(await busy()).toBe(true);
    expect(await busy(NOW + 1_000)).toBe(false);
    await db.run(function* (q) {
      const { runnerHelper } = q.t;
      yield* q.exec(
        q.orm.update(runnerHelper).set({ endedAt: NOW }).where(eq(runnerHelper.id, "helper")),
      );
    });
    expect(await busy()).toBe(false);
  });
});
