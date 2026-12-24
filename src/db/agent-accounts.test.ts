import { afterEach, expect, test } from "bun:test";
import type { RunnerCommand } from "../runner-protocol";
import { seed as insert } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import {
  AgentAccountError,
  postgresDb,
  runnerAccountUnsupportedSteps,
  agentAccountOverviewSteps,
  saveAgentModelCatalogSteps,
  ensureRunnerAgentPolicySteps,
  insertAgentModelProbeSteps,
  insertRunnerExecutionUsageSteps,
  sealAgentSessionSnapshotSteps,
  bindAgentAccount,
  commandAccount,
  createAgentAccount,
  listAgentBindings,
  recordCommandAccount,
  recordRunnerAccountCapability,
  removeAgentAccount,
  removeAgentBinding,
  renameAgentAccount,
  setAgentAccountEnabled,
  type Db,
  type Q,
} from "./index";

const NOW = 1_800_000_000_000;

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
});

function seed(db: Db, workspace: string, runners: string[]) {
  const user = `user-${workspace}`;
  return insert(
    db,
    (q) =>
      q.orm.insert(q.t.workspace).values({
        id: workspace,
        linearOrganizationId: `org-${workspace}`,
        name: workspace,
        createdAt: NOW,
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({
          id: user,
          linearUserId: `linear-${workspace}`,
          name: "Owner",
          email: `${workspace}@example.test`,
        })
        .onConflictDoNothing(),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: workspace,
        userId: user,
        role: "admin",
        source: "manual",
        active: 1,
        checkedAt: NOW,
      }),
    ...runners.map(
      (runner) => (q: Q) =>
        q.orm.insert(q.t.runner).values({
          id: runner,
          workspaceId: workspace,
          ownerUserId: user,
          name: runner,
          status: "active",
          createdAt: NOW,
        }),
    ),
  );
}

async function fresh() {
  const { db, close } = await tempStore();
  closes.push(close);
  await seed(db, "W1", ["R1", "R2"]);
  await seed(db, "W2", ["R3"]);
  return db;
}

const refused = (message: string) => ({ cause: { message: expect.stringContaining(message) } });

const hostStatus = (db: Db, runnerVersion: string) =>
  insert(db, (q) =>
    q.orm
      .insert(q.t.runnerHostStatus)
      .values({ runnerId: "R1", runnerVersion, reportedAt: NOW })
      .onConflictDoUpdate({ target: q.t.runnerHostStatus.runnerId, set: { runnerVersion } }),
  );

async function code(run: () => unknown) {
  try {
    await run();
  } catch (error) {
    if (error instanceof AgentAccountError) return error.code;
    throw error;
  }
  return null;
}

const base = { issuedAt: NOW, expiresAt: NOW + 60_000 };
const loginCheck = (
  id: string,
  runnerId: string,
  workspaceId: string,
  account?: { accountId: string; bindingId: string },
): RunnerCommand => ({
  ...base,
  id,
  runnerId,
  workspaceId,
  type: "login_check",
  agent: "claude",
  ...(account ? { account } : {}),
});
const probe = (
  id: string,
  runnerId: string,
  workspaceId: string,
  account?: { accountId: string; bindingId: string },
): RunnerCommand => ({
  ...base,
  id,
  runnerId,
  workspaceId,
  type: "probe",
  profile: { agent: "claude", model: null },
  ...(account ? { account } : {}),
});

test("one account has several bindings and rejects duplicates and foreign workspaces", async () => {
  const db = await fresh();
  const a = await createAgentAccount(db, {
    ownerUserId: "user-W1",
    workspaceId: "W1",
    agent: "claude",
    label: "Team",
    now: NOW,
  });
  expect(
    await code(
      async () =>
        await createAgentAccount(db, {
          ownerUserId: "user-W1",
          workspaceId: "W1",
          agent: "claude",
          label: " team ",
          now: NOW,
        }),
    ),
  ).toBe("duplicate");
  expect(
    (
      await createAgentAccount(db, {
        ownerUserId: "user-W1",
        workspaceId: "W1",
        agent: "codex",
        label: "Team",
        now: NOW,
      })
    ).agent,
  ).toBe("codex");
  expect(
    await code(
      async () =>
        await createAgentAccount(db, {
          ownerUserId: "user-W1",
          workspaceId: "W1",
          agent: "claude",
          label: "",
          now: NOW,
        }),
    ),
  ).toBe("invalid");
  expect(
    await code(
      async () =>
        await createAgentAccount(db, {
          ownerUserId: "user-W1",
          workspaceId: "nope",
          agent: "claude",
          label: "X",
          now: NOW,
        }),
    ),
  ).toBe("not_found");

  const first = await bindAgentAccount(db, {
    userId: "user-W1",
    workspaceId: "W1",
    accountId: a.id,
    runnerId: "R1",
    now: NOW,
  });
  const second = await bindAgentAccount(db, {
    userId: "user-W1",
    workspaceId: "W1",
    accountId: a.id,
    runnerId: "R2",
    now: NOW + 1,
  });
  expect([first.quotaScope, second.quotaScope]).toEqual(["account", "account"]);
  expect((await listAgentBindings(db, "W1", a.id)).map((binding) => binding.runnerId)).toEqual([
    "R1",
    "R2",
  ]);
  expect(
    await code(
      async () =>
        await bindAgentAccount(db, {
          userId: "user-W1",
          workspaceId: "W1",
          accountId: a.id,
          runnerId: "R1",
          now: NOW,
        }),
    ),
  ).toBe("duplicate");
  expect(
    await code(
      async () =>
        await bindAgentAccount(db, {
          userId: "user-W1",
          workspaceId: "W1",
          accountId: a.id,
          runnerId: "R3",
          now: NOW,
        }),
    ),
  ).toBe("foreign_workspace");
  expect(
    await code(
      async () =>
        await bindAgentAccount(db, {
          userId: "user-W1",
          workspaceId: "W2",
          accountId: a.id,
          runnerId: "R3",
          now: NOW,
        }),
    ),
  ).toBe("foreign_workspace");
  expect(await code(async () => await listAgentBindings(db, "W2", a.id))).toBe("foreign_workspace");
  expect(
    await code(
      async () =>
        await renameAgentAccount(db, {
          workspaceId: "W2",
          accountId: a.id,
          label: "X",
          now: NOW,
        }),
    ),
  ).toBe("foreign_workspace");

  await removeAgentBinding(db, { workspaceId: "W1", bindingId: first.id, now: NOW + 1 });
  expect(
    (
      await bindAgentAccount(db, {
        userId: "user-W1",
        workspaceId: "W1",
        accountId: a.id,
        runnerId: "R1",
        now: NOW + 2,
      })
    ).removedAt,
  ).toBeNull();
});

test("the schema keeps each binding to one workspace, account and agent", async () => {
  const db = await fresh();
  const a = await createAgentAccount(db, {
    ownerUserId: "user-W1",
    workspaceId: "W1",
    agent: "claude",
    label: "A",
    now: NOW,
  });
  const bind = (workspace: string, agent: string, runner: string, quotaScope = "account") =>
    insert(db, (q) =>
      q.orm.insert(q.t.agentAccountBinding).values({
        id: `B-${workspace}-${agent}-${runner}`,
        workspaceId: workspace,
        accountId: a.id,
        agent,
        runnerId: runner,
        quotaScope,
        createdAt: NOW,
      }),
    );
  await expect(bind("W1", "codex", "R1")).rejects.toMatchObject(refused("foreign key"));
  await expect(bind("W2", "claude", "R3")).rejects.toMatchObject(refused("foreign key"));
  await expect(bind("W1", "claude", "R1", "runner")).rejects.toMatchObject(
    refused("check constraint"),
  );
  await expect(bind("W1", "claude", "missing")).rejects.toMatchObject(refused("foreign key"));
  await bind("W1", "claude", "R1");
  expect((await listAgentBindings(db, "W1", a.id)).map((row) => row.id)).toEqual([
    "B-W1-claude-R1",
  ]);
});

test("a command without an account records none", async () => {
  const db = await fresh();
  expect(await recordCommandAccount(db, loginCheck("C1", "R1", "W1"), NOW)).toBeNull();
  expect(await recordCommandAccount(db, probe("C2", "R2", "W1"), NOW)).toBeNull();
  expect(
    await recordCommandAccount(
      db,
      {
        ...base,
        id: "C3",
        runnerId: "R1",
        workspaceId: "W1",
        type: "cancel",
        runId: "run",
        generation: 1,
      },
      NOW,
    ),
  ).toBeNull();
  for (const id of ["C1", "C2", "C3", "unknown"]) expect(await commandAccount(db, id)).toBeNull();
});

test("a named account is refused unless the runner reports the binding", async () => {
  const db = await fresh();
  const a = await createAgentAccount(db, {
    ownerUserId: "user-W1",
    workspaceId: "W1",
    agent: "claude",
    label: "A",
    now: NOW,
  });
  const bound = await bindAgentAccount(db, {
    userId: "user-W1",
    workspaceId: "W1",
    accountId: a.id,
    runnerId: "R1",
    now: NOW,
  });
  const named = { accountId: a.id, bindingId: bound.id };
  const attempt = (id: string, account = named, runner = "R1", workspace = "W1") =>
    code(async () => await recordCommandAccount(db, probe(id, runner, workspace, account), NOW));
  expect(await attempt("N1")).toBe("runner_unsupported");
  await recordRunnerAccountCapability(db, "R1", { protocol: 1, bindings: [] }, NOW);
  expect(await attempt("N4")).toBe("runner_unsupported");
  await recordRunnerAccountCapability(
    db,
    "R1",
    { protocol: 1, bindings: [{ bindingId: bound.id, agent: "codex" }] },
    NOW,
  );
  expect(await attempt("N5")).toBe("runner_unsupported");
  await recordRunnerAccountCapability(
    db,
    "R1",
    { protocol: 1, bindings: [{ bindingId: bound.id, agent: "claude" }] },
    NOW,
  );
  expect(await attempt("N6")).toBeNull();
  expect(await commandAccount(db, "N6")).toMatchObject({
    accountId: a.id,
    bindingId: bound.id,
    named: true,
  });
  await expect(recordCommandAccount(db, probe("N6", "R1", "W1", named), NOW)).rejects.toMatchObject(
    refused("duplicate key"),
  );
  expect(await attempt("N7", { ...named, accountId: "OTHER" })).toBe("binding_mismatch");
  expect(await attempt("N8", named, "R2")).toBe("binding_mismatch");
  expect(await attempt("N9", named, "R3", "W2")).toBe("foreign_workspace");
  expect(await attempt("N10", { ...named, bindingId: "MISSING" })).toBe("not_found");

  await recordRunnerAccountCapability(db, "R1", undefined, NOW);
  expect(await attempt("N11")).toBe("runner_unsupported");
});

test("identity stays attached after an account is disabled or removed", async () => {
  const db = await fresh();
  const a = await createAgentAccount(db, {
    ownerUserId: "user-W1",
    workspaceId: "W1",
    agent: "claude",
    label: "A",
    now: NOW,
  });
  const bound = await bindAgentAccount(db, {
    userId: "user-W1",
    workspaceId: "W1",
    accountId: a.id,
    runnerId: "R1",
    now: NOW,
  });
  await hostStatus(db, "0.1.84");
  await recordRunnerAccountCapability(
    db,
    "R1",
    { protocol: 1, bindings: [{ bindingId: bound.id, agent: "claude" }] },
    NOW,
  );
  const named = { accountId: a.id, bindingId: bound.id };
  await recordCommandAccount(db, probe("BEFORE", "R1", "W1", named), NOW);

  await setAgentAccountEnabled(db, {
    workspaceId: "W1",
    accountId: a.id,
    enabled: false,
    now: NOW,
  });
  expect(
    await code(async () => await recordCommandAccount(db, probe("OFF", "R1", "W1", named), NOW)),
  ).toBe("disabled");
  expect((await recordCommandAccount(db, loginCheck("CHECK", "R1", "W1", named), NOW))?.named).toBe(
    true,
  );

  await removeAgentAccount(db, { workspaceId: "W1", accountId: a.id, now: NOW + 1 });
  expect(
    await code(async () => await recordCommandAccount(db, probe("GONE", "R1", "W1", named), NOW)),
  ).toBe("removed");
  expect((await listAgentBindings(db, "W1", a.id))[0]?.removedAt).toBe(NOW + 1);
  expect(await commandAccount(db, "BEFORE")).toMatchObject({
    accountId: a.id,
    bindingId: bound.id,
  });
  expect(
    await code(
      async () =>
        await setAgentAccountEnabled(db, {
          workspaceId: "W1",
          accountId: a.id,
          enabled: true,
          now: NOW,
        }),
    ),
  ).toBe("removed");
  expect(
    (
      await createAgentAccount(db, {
        ownerUserId: "user-W1",
        workspaceId: "W1",
        agent: "claude",
        label: "A",
        now: NOW + 2,
      })
    ).label,
  ).toBe("A");
});

test("provider accounts survive disabling the registry without enabling dispatch", async () => {
  const db = await fresh();
  const agent = "sample-agent";
  let enabled = true;
  const active = postgresDb(db.orm, () =>
    enabled ? new Map([[agent, "Sample agent"]]) : undefined,
  );
  const entry = { workspaceId: "W1", ownerUserId: "user-W1", agent, label: "Sample", now: NOW };
  const saved = await createAgentAccount(active, entry);
  expect(saved.agent).toBe(agent);
  const binding = await bindAgentAccount(active, {
    workspaceId: "W1",
    userId: "user-W1",
    accountId: saved.id,
    runnerId: "R1",
    now: NOW,
  });
  await recordRunnerAccountCapability(active, "R1", { protocol: 1, bindings: [] }, NOW);
  expect(
    await active.run((q) => runnerAccountUnsupportedSteps(q, "R1", binding.id, agent)),
  ).toContain("unavailable");
  const command: RunnerCommand = {
    ...base,
    id: "CMD",
    runnerId: "R1",
    workspaceId: "W1",
    type: "probe",
    profile: { agent, model: null },
  };
  await expect(recordCommandAccount(active, command, NOW)).rejects.toThrow(/launch/);
  enabled = false;
  expect(await active.run((q) => agentAccountOverviewSteps(q, "W1", NOW))).toContainEqual(
    expect.objectContaining({ id: saved.id, agent }),
  );
  await expect(createAgentAccount(active, entry)).rejects.toThrow(/Unknown.*sample-agent/);
  await expect(recordCommandAccount(active, command, NOW)).rejects.toThrow(/Unknown.*sample-agent/);
  await expect(
    setAgentAccountEnabled(active, {
      workspaceId: "W1",
      accountId: saved.id,
      enabled: true,
      now: NOW,
    }),
  ).rejects.toThrow(/Unknown/);
});

test("unregistered IDs fail before constrained writes", async () => {
  const db = await fresh();
  const agent = "plausible";
  const common = { agent, runnerId: "R1", userId: "user-W1", model: "", commandId: "c" };
  const unknown = /Unknown.*plausible/;
  await expect(db.run((q) => ensureRunnerAgentPolicySteps(q, common))).rejects.toThrow(unknown);
  await expect(
    db.run((q) => saveAgentModelCatalogSteps(q, { ...common, resultJson: "{}", updatedAt: NOW })),
  ).rejects.toThrow(unknown);
  await expect(
    db.run((q) => insertAgentModelProbeSteps(q, { ...common, requestedAt: NOW })),
  ).rejects.toThrow(unknown);
  await expect(
    db.run((q) =>
      insertRunnerExecutionUsageSteps(q, {
        ...common,
        ownerUserId: "user-W1",
        itemId: null,
        runId: null,
        role: "implementer",
        purpose: "work",
        startedAt: NOW,
        placementReason: null,
      }),
    ),
  ).rejects.toThrow(unknown);
  await expect(
    db.run((q) =>
      sealAgentSessionSnapshotSteps(q, {
        ...common,
        runId: "r",
        generation: 1,
        agentVersion: "1",
        sessionId: "sid",
        workspacePath: "/work",
        commitSha: "abc",
        turn: 0,
        ownerUserId: "user-W1",
        sealedSize: 1,
        sha256: "a",
        sealedAt: NOW,
      }),
    ),
  ).rejects.toThrow(unknown);
});
