import { afterEach, expect, test } from "bun:test";
import {
  consumeWorkspaceBootstrap,
  putWorkspaceUser,
  recordLinearInstallation,
  recordRunnerCapacity,
} from "../db";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../workspace";
import { sqlRun, tempStore } from "../../test/pglite";
import { signInFixtureRunner } from "../../test/pglite-fixtures";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function fixture() {
  const { db, close } = await tempStore();
  cleanup.push(close);
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Acme",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  await sqlRun(
    db,
    "INSERT INTO runner(id,workspace_id,owner_user_id,name,status,created_at,last_seen_at) VALUES(?,?,?,'runner','active',?,?)",
    ["runner", workspace.id, userId, now, now],
  );
  await recordRunnerCapacity(db, "runner", 1, 1, 2);
  await signInFixtureRunner(db, "runner", "codex");
  return { db, now, workspace };
}

test("only Slack replies, repository summaries and probe helpers are stored without a Linear session", async () => {
  const { db, now, workspace } = await fixture();
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "app",
    appUserId: "app-user",
    sessionId: "session-1",
    teamId: "team",
    observedAtMs: now,
  });
  let n = 0;
  const insert = (purpose: string, sessionId: string | null) =>
    sqlRun(
      db,
      "INSERT INTO runner_helper(id,runner_id,workspace_id,session_id,session_generation,runner_fence,envelope,expires_at,purpose) VALUES(?,'runner',?,?,0,0,'{}',?,?)",
      [`helper-${n++}`, workspace.id, sessionId, now + 60_000, purpose],
    );
  await insert("repository_summary", null);
  await insert("slack_reply", null);
  await insert("probe_distill", null);
  await insert("probe_write", null);
  await insert("classify", "session-1");
  for (const [purpose, sessionId] of [
    ["repository_summary", "session-1"],
    ["slack_reply", "session-1"],
    ["probe_distill", "session-1"],
    ["probe_write", "session-1"],
    ["classify", null],
  ] as const)
    await expect(insert(purpose, sessionId)).rejects.toThrow();
});
