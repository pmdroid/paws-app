import { boundPlacementAccounts } from "./bound-runner-account";
import { CURRENT_RUNNER_RELEASE } from "./pglite-fixtures";
import { expect, test } from "bun:test";
import { sql, type SQL } from "drizzle-orm";
import { generateKeyPairSync } from "node:crypto";
import { createRunnerHelpers } from "../src/runner-helpers";
import {
  recordLinearInstallation,
  putWorkspaceUser,
  syncWorkspaceMember,
  recordRunnerHostStatus,
  syncSteps,
  type Db,
} from "../src/db";
import { tempStore } from "./pglite";

const exec = (db: Db, query: SQL) => db.orm.execute(query);
type Rows = Record<string, unknown>[];
const one = async (db: Db, query: SQL) => {
  const result = (await exec(db, query)) as Rows | { rows: Rows };
  return (Array.isArray(result) ? result : result.rows)[0];
};

async function seed() {
  const { db, close } = await tempStore();
  let now = Date.now();
  await exec(
    db,
    sql`INSERT INTO workspace(id,linear_organization_id,name,created_at) VALUES('ws','org','Workspace',1)`,
  );
  await putWorkspaceUser(db, {
    id: "admin",
    linearUserId: "linear-admin",
    name: "Admin",
    email: "admin@example.invalid",
  });
  await syncWorkspaceMember(db, {
    workspaceId: "ws",
    userId: "admin",
    role: "admin",
    active: true,
    teamIds: [],
    now,
  });
  await recordLinearInstallation(db, {
    sessionId: "reporting-session",
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    teamId: "team",
    observedAtMs: now,
  });
  // Reporting sessions are often already stopped when the daily job runs.
  await exec(db, sql`UPDATE linear_session SET stopped_at=${now - 1000}`);
  await exec(
    db,
    sql`INSERT INTO runner(id,workspace_id,owner_user_id,name,status,created_at,last_seen_at) VALUES('runner','ws','admin','Runner','active',${now},${now})`,
  );
  await exec(db, sql`INSERT INTO runner_agent_policy(runner_id,agent) VALUES('runner','codex')`);
  await recordRunnerHostStatus(db, "runner", { runnerVersion: CURRENT_RUNNER_RELEASE }, now);
  await boundPlacementAccounts(db);
  const { privateKey } = generateKeyPairSync("ed25519");
  const helpers = createRunnerHelpers({
    store: db,
    keyId: "key",
    privateKey,
    now: () => now,
  });
  return {
    db,
    close,
    now,
    helpers,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("one-runner foreground placement preempts grouping and fences its old lease", async () => {
  const { createRunnerPlacement } = await import("../src/runner-placement");
  const f = await seed();
  try {
    const profile = { agent: "codex" as const, model: null };
    const placement = createRunnerPlacement({ store: f.db, now: () => f.now });
    await exec(
      f.db,
      sql`UPDATE linear_session SET stopped_at=NULL,creator_id='linear-admin',issue_id='issue'`,
    );
    const [candidate] = await placement.candidates({
      sessionId: "reporting-session",

      profile,
      role: "implementer",
      purpose: "helper",
    });
    const account = candidate!.account!;
    const maintenance = await f.helpers.dispatch({
      account: { accountId: account.accountId, bindingId: account.bindingId },
      runnerId: "runner",
      sessionId: "reporting-session",
      purpose: "finding_groups",
      profile,
      prompt: "Group findings",
    });
    await f.db.transaction((q) =>
      placement.startedSteps(q, {
        account,
        commandId: maintenance.command.id,
        runnerId: "runner",
        sessionId: "reporting-session",
        profile,
        role: "implementer",
        purpose: "helper",
        startedAt: f.now,
      }),
    );
    await recordLinearInstallation(f.db, {
      sessionId: "interactive",
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      teamId: "team",
      observedAtMs: f.now,
    });
    await exec(
      f.db,
      sql`UPDATE linear_session SET creator_id='linear-admin',issue_id='issue' WHERE session_id='interactive'`,
    );
    const candidates = await placement.candidates({
      sessionId: "interactive",
      profile,
      role: "implementer",
      purpose: "helper",
    });
    expect(candidates.map((row) => row.id)).toContain("runner");
    expect((await f.helpers.current(maintenance.command.id)).command.purpose).toBe(
      "finding_groups",
    );
    // Invalid dispatch must not fence maintenance either.
    await expect(
      f.helpers.dispatch({
        runnerId: "runner",
        sessionId: "interactive",
        purpose: "classify",
        profile,
        prompt: "x".repeat(65537),
      }),
    ).rejects.toThrow();
    expect((await f.helpers.current(maintenance.command.id)).command.purpose).toBe(
      "finding_groups",
    );
    // A failure after fencing must roll back the fence and usage changes as well.
    await exec(
      f.db,
      sql`CREATE FUNCTION refuse_helper() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'Admission failed'; END $$ LANGUAGE plpgsql`,
    );
    await exec(
      f.db,
      sql`CREATE TRIGGER refuse_helper BEFORE INSERT ON runner_helper FOR EACH ROW EXECUTE FUNCTION refuse_helper()`,
    );
    const refused = (await f.helpers
      .dispatch({
        runnerId: "runner",
        sessionId: "interactive",
        purpose: "classify",
        profile,
        prompt: "Classify",
      })
      .catch((error: unknown) => error)) as Error;
    expect(String(refused.cause)).toContain("Admission failed");
    expect((await f.helpers.current(maintenance.command.id)).command.purpose).toBe(
      "finding_groups",
    );
    await exec(f.db, sql`DROP TRIGGER refuse_helper ON runner_helper`);
    const foreground = await f.helpers.dispatch({
      runnerId: "runner",
      sessionId: "interactive",
      purpose: "classify",
      profile,
      prompt: "Classify",
    });
    expect(foreground.command.purpose).toBe("classify");
    await expect(f.helpers.current(maintenance.command.id)).rejects.toThrow("unavailable");
    expect(
      (
        await one(
          f.db,
          sql`SELECT outcome FROM runner_execution_usage WHERE command_id=${maintenance.command.id}`,
        )
      )?.outcome,
    ).toBe("preempted");
  } finally {
    await f.close();
  }
});

test("cleanup accounting cannot replace a local abort and reports cancellation instead of heartbeat loss", async () => {
  const { createRemoteSessionAgentRunner } = await import("../src/runner-backend");
  const f = await seed();
  try {
    await exec(f.db, sql`UPDATE linear_session SET stopped_at=NULL`);
    const abort = new AbortController();
    const original = new Error("Original stop");
    const outcomes: string[] = [];
    const runner = createRemoteSessionAgentRunner({
      store: f.db,
      helpers: {
        ...f.helpers,
        *dispatchSteps(q, input) {
          const issued = yield* f.helpers.dispatchSteps(q, input);
          abort.abort(original);
          return issued;
        },
      },
      placement: {
        async candidates() {
          return [{ id: "runner", workspaceId: "ws" }];
        },
        startedSteps: () => syncSteps(() => {}),
        finishedSteps: (_q, input) =>
          syncSteps(() => {
            outcomes.push(input.failure ?? "result");
            throw new Error("Receipt cleanup failed");
          }),
      },
    });
    await expect(
      runner.forSession(
        "reporting-session",
        "classify",
      )({
        role: "implementer",
        profile: { agent: "codex", model: null },
        itemId: "",
        runId: "",
        worktreePath: "",
        pawsRoot: "",
        readOnly: true,
        prompt: "Classify",
        signal: abort.signal,
      }),
    ).rejects.toBe(original);
    expect(outcomes).toEqual(["cancelled"]);
    expect(
      (await one(f.db, sql`SELECT ended_at AS ended FROM runner_helper`))?.ended,
    ).not.toBeNull();
  } finally {
    await f.close();
  }
});

test("ranking idle and excluded runners never fences maintenance on another runner", async () => {
  const { createRunnerPlacement } = await import("../src/runner-placement");
  const f = await seed();
  try {
    await exec(
      f.db,
      sql`UPDATE linear_session SET stopped_at=NULL,creator_id='linear-admin',issue_id='issue'`,
    );
    await exec(
      f.db,
      sql`INSERT INTO runner(id,workspace_id,owner_user_id,name,status,created_at,last_seen_at) SELECT 'idle',workspace_id,owner_user_id,'Idle','active',created_at,last_seen_at FROM runner WHERE id='runner'`,
    );
    await exec(f.db, sql`INSERT INTO runner_agent_policy(runner_id,agent) VALUES('idle','codex')`);
    const profile = { agent: "codex" as const, model: null };
    const maintenance = await f.helpers.dispatch({
      runnerId: "runner",
      sessionId: "reporting-session",
      purpose: "finding_groups",
      profile,
      prompt: "Group",
    });
    const placement = createRunnerPlacement({ store: f.db, now: () => f.now });
    const request = {
      sessionId: "reporting-session",
      profile,
      role: "implementer" as const,
      purpose: "helper" as const,
    };
    await boundPlacementAccounts(f.db);
    const candidates = await placement.candidates(request);
    expect(candidates[0]!.id).toBe("idle");
    await f.helpers.dispatch({
      runnerId: candidates[0]!.id,
      sessionId: "reporting-session",
      purpose: "classify",
      profile,
      prompt: "Classify",
    });
    expect((await f.helpers.current(maintenance.command.id)).command.purpose).toBe(
      "finding_groups",
    );
    expect(
      await placement.candidates({ ...request, excludeRunnerIds: ["runner", "idle"] }),
    ).toEqual([]);
    expect((await f.helpers.current(maintenance.command.id)).command.purpose).toBe(
      "finding_groups",
    );
  } finally {
    await f.close();
  }
});
