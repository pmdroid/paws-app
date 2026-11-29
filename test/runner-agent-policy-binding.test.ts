import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  bindAgentAccount,
  createAgentAccount,
  openPawsStore,
  PG_MIGRATIONS_FOLDER,
  pgSchema,
  postgresDb,
  putWorkspaceUser,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { createRunnerModels } from "../src/runner-models";
import { createRunnerWork } from "../src/runner-work";
import { workspaceId } from "../src/workspace";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun, tempStore } from "./pglite";
import { currentRunnerHost, reportFixtureBindings, seed, seedCredential } from "./pglite-fixtures";
import journal from "../src/db/drizzle-pg/meta/_journal.json";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const policies = (db: Db) =>
  sqlRows<{ runner_id: string; agent: string; virtual_finish: number }>(
    db,
    "SELECT runner_id, agent, virtual_finish FROM runner_agent_policy ORDER BY runner_id, agent",
  );

test("binding a signed-in Claude account lets the model refresh probe it and keep its catalog", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "policy-owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = workspaceId(),
    runnerId = workspaceId();
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: workspace, linearOrganizationId: workspace, name: "Policy", createdAt: now }),
  );
  await syncWorkspaceMember(db, {
    workspaceId: workspace,
    userId,
    role: "admin",
    active: true,
    teamIds: [],
    now,
  });
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: runnerId,
        workspaceId: workspace,
        ownerUserId: userId,
        name: "New host",
        status: "active",
        createdAt: now,
        lastSeenAt: now,
      }),
    (q) => currentRunnerHost(q, runnerId, now),
  );
  const account = await createAgentAccount(db, {
    workspaceId: workspace,
    ownerUserId: userId,
    agent: "claude",
    label: "claude",
    now,
  });
  await seedCredential(db, account.id, "claude", now);
  await bindAgentAccount(db, {
    workspaceId: workspace,
    userId,
    accountId: account.id,
    runnerId,
    now,
  });
  await reportFixtureBindings(db, workspace, runnerId, now);
  expect(await policies(db)).toEqual([{ runner_id: runnerId, agent: "claude", virtual_finish: 0 }]);

  const work = createRunnerWork({
    store: db,
    keyId: "policy",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => now,
  });
  const models = createRunnerModels({ store: db, work, now: () => now });
  await models.refresh();
  const [probe] = await sqlRows<{ command_id: string; agent: string; model: string }>(
    db,
    "SELECT command_id, agent, model FROM agent_model_probe",
  );
  expect(probe).toMatchObject({ agent: "claude", model: "" });
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerHealthResult).values({
      commandId: probe!.command_id,
      runnerId,
      resultJson: JSON.stringify({
        executionId: workspaceId(),
        commandId: probe!.command_id,
        role: "reviewer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        models: [{ id: "opus", name: "Opus" }],
      }),
      receivedAt: now,
    }),
  );
  await models.refresh();
  expect(await sqlRows(db, "SELECT runner_id, agent, model FROM agent_model_catalog")).toEqual([
    { runner_id: runnerId, agent: "claude", model: "" },
  ]);
});

test("the backfill adds policy rows for live bindings and keeps existing rows", async () => {
  const dir = join(tempHome(), "pglite");
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const entries = journal.entries.slice(
    0,
    journal.entries.findIndex((entry) => entry.tag === "0062_backfill_runner_agent_policy"),
  );
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  const client = new PGlite(dir, { extensions: { citext } });
  const pg = drizzle({ client, schema: pgSchema });
  await migrate(pg, { migrationsFolder: folder });
  const old = postgresDb(pg);
  const runner = (id: string, status: string, revokedAt: string) =>
    `INSERT INTO runner (id, workspace_id, owner_user_id, name, status, created_at, revoked_at) VALUES ('${id}', 'w', 'u', '${id}', '${status}', 1, ${revokedAt})`;
  const account = (id: string, agent: string) =>
    `INSERT INTO agent_account (id, workspace_id, agent, label, created_at, updated_at) VALUES ('${id}', 'w', '${agent}', '${id}', 1, 1)`;
  const binding = (
    id: string,
    accountId: string,
    agent: string,
    runnerId: string,
    removed: string,
  ) =>
    `INSERT INTO agent_account_binding (id, workspace_id, account_id, agent, runner_id, quota_scope, created_at, removed_at) VALUES ('${id}', 'w', '${accountId}', '${agent}', '${runnerId}', 'account', 1, ${removed})`;
  for (const statement of [
    "SET session_replication_role = replica",
    runner("live", "active", "NULL"),
    runner("gone", "revoked", "5"),
    account("claude-1", "claude"),
    account("claude-2", "claude"),
    account("codex-1", "codex"),
    account("grok-1", "grok"),
    binding("b1", "claude-1", "claude", "live", "NULL"),
    binding("b2", "claude-2", "claude", "live", "NULL"),
    binding("b3", "codex-1", "codex", "live", "NULL"),
    binding("b4", "grok-1", "grok", "live", "3"),
    binding("b5", "claude-1", "claude", "gone", "NULL"),
    "INSERT INTO runner_agent_policy (runner_id, agent, virtual_finish) VALUES ('live', 'codex', 7)",
  ])
    await sqlRun(old, statement);
  await client.close();

  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  try {
    expect(await policies(migrated.store)).toEqual([
      { runner_id: "live", agent: "claude", virtual_finish: 0 },
      { runner_id: "live", agent: "codex", virtual_finish: 7 },
    ]);
  } finally {
    await migrated.close();
  }
});
