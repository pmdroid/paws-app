import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { pawsPaths, useSettingsStore, writeExperimentalSettings } from "../src/config";
import {
  ConnectionsDisabledError,
  ConnectionUnavailableError,
  openConnections,
  type InstallationView,
} from "../src/connections";
import { replaceScopedCredentialSteps } from "../src/credentials";
import type { Db } from "../src/db";
import { writeStoredToken } from "../src/linear";
import { handleConnectionsSettingsRequest, homeConnections } from "../src/settings";
import { markSlackInstallationSteps } from "../src/slack";
import { openToolGrants } from "../src/tool-grants";
import { tempHome } from "./helpers";
import { sectionSettings } from "./saved-settings";
import { sqlRows, sqlRun, tempStore } from "./pglite";

const SENTINEL = "SENTINEL-installation-token";
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

const SEED = [
  "INSERT INTO workspace (id, linear_organization_id, name, created_at) VALUES ('W1', 'ORG1', 'Acme', 1)",
  "INSERT INTO workspace_user (id, linear_user_id, name, email) VALUES ('maya', 'lin-maya', 'Maya', 'maya@acme.test')",
  "INSERT INTO linear_session (session_id, organization_id, oauth_client_id, app_user_id, created_at, installation_observed_at) VALUES ('s1', 'ORG1', 'C1', 'app-paws', 1, 1)",
  "INSERT INTO linear_installation_permission (organization_id, oauth_client_id, app_user_id, all_public_teams, observed_at) VALUES ('ORG1', 'C1', 'app-paws', 0, 1)",
  "INSERT INTO linear_team_access (organization_id, oauth_client_id, app_user_id, team_id, allowed, observed_at) VALUES ('ORG1', 'C1', 'app-paws', 'T-ENG', 1, 1), ('ORG1', 'C1', 'app-paws', 'T-OPS', 0, 1)",
  `INSERT INTO workspace_github_connection (workspace_id, secret_id, actor_id, installation_id, repositories) VALUES ('W1', 'github-secret', 'maya', '77', '["acme/api","acme/web"]')`,
  `INSERT INTO setting VALUES ('slack.channel:W1', '{"teamId":"T0ONE","channelId":"C0ONE","generation":1}', 0)`,
];

async function fixture() {
  const home = tempHome();
  const { db, close } = await tempStore();
  cleanup.push(close, () => rmSync(home, { recursive: true, force: true }));
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanup.push(() => settings.release());
  await writeExperimentalSettings(home, { slackAgent: true });
  const dir = pawsPaths(home).secretsDir;
  for (const statement of SEED) await sqlRun(db, statement);
  await writeStoredToken(db, dir, {
    accessToken: SENTINEL,
    refreshToken: `${SENTINEL}-refresh`,
    expiresAtMs: Date.now() + 3_600_000,
    scope: "read,write",
    actor: "app",
  });
  await installSlack(db, home, "W1", "T0ONE");
  const connections = homeConnections(home, db);
  const shared = { workspaceId: "W1", memberId: null };
  const call = (path: string, method = "GET", role = "admin", workspaceId = "W1") =>
    handleConnectionsSettingsRequest(
      new Request(`http://127.0.0.1${path}`, { method, headers: { "x-paws-csrf": "csrf" } }),
      { connections, workspaceId, csrfToken: "csrf", role, userId: "maya" },
    );
  const installations = () => connections.installations(shared);
  return { home, db, dir, connections, shared, call, installations };
}

async function installSlack(db: Db, home: string, workspaceId: string, team: string, version = 0) {
  const dir = pawsPaths(home).secretsDir;
  const token = JSON.stringify({
    accessToken: `${SENTINEL}-slack`,
    refreshToken: null,
    expiresAtMs: null,
    scope: "chat:write",
    teamId: team,
    teamName: `${team} Slack`,
    botUserId: "B0PAWS",
    appId: "A1",
  });
  await db.transaction(function* (q) {
    const scope = { kind: "slack", workspace: `team:${team}` } as const;
    yield* replaceScopedCredentialSteps(q, dir, scope, workspaceId, 0);
    const own = { kind: "slack", workspace: workspaceId } as const;
    yield* replaceScopedCredentialSteps(q, dir, own, token, version);
    yield* markSlackInstallationSteps(q, workspaceId, 1);
  });
}

const sourced = (views: readonly InstallationView[], source: string) =>
  views.find((view) => view.source === source);

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

const grantsOf = (f: Fixture) =>
  openToolGrants({ db: f.db, connections: f.connections, enabled: async () => true });

async function adopt(f: Fixture, source: string, role = "admin", workspaceId = "W1") {
  const path = `/api/settings/connections/installations/${source}`;
  const response = await f.call(path, "POST", role, workspaceId);
  return { status: response!.status, body: (await response!.json()) as Record<string, unknown> };
}

describe("existing installations in Connections", () => {
  test("each installation appears once with its own identity and no credential copy", async () => {
    const f = await fixture();
    const views = await f.installations();
    expect(views.map((view) => [view.source, view.status, view.connection])).toEqual([
      ["linear", "active", null],
      ["github", "active", null],
      ["slack", "active", null],
    ]);
    expect(sourced(views, "linear")).toMatchObject({
      organization: { id: "ORG1", name: "Acme" },
      account: { type: "linear_app", id: "app-paws" },
      scope: { allPublicTeams: false, teams: [{ allowed: true }, { allowed: false }] },
    });
    expect(sourced(views, "github")).toMatchObject({
      externalInstallationId: "77",
      organization: { id: "acme" },
      connectedBy: "Maya",
      scope: { repositories: ["acme/api", "acme/web"] },
    });
    expect(sourced(views, "slack")).toMatchObject({
      organization: { id: "T0ONE", name: "T0ONE Slack" },
      account: { type: "slack_bot", id: "B0PAWS" },
      scope: { kind: "slack_channel", channelId: "C0ONE" },
    });

    const ids: string[] = [];
    for (const source of ["linear", "github", "slack"]) {
      const once = await adopt(f, source);
      expect(once.status).toBe(200);
      expect((await adopt(f, source)).body.id).toBe(once.body.id);
      ids.push(once.body.id as string);
    }
    const text = await (await f.call("/api/settings/connections"))!.text();
    expect(text).not.toContain(SENTINEL);
    const body = JSON.parse(text) as { installations: InstallationView[] };
    expect(body.installations.map((view) => view.connection?.id)).toEqual(ids);
    expect(await sqlRows(f.db, "SELECT * FROM connection_secret")).toEqual([]);
    const read = await f.connections.read(f.shared, ids[0]!, "https://api.linear.app");
    expect(read).toMatchObject({ kind: "reference", source: "linear" });
  });

  test("a revoked Linear app stops the reference until a reconnect restores the same one", async () => {
    const f = await fixture();
    const id = (await adopt(f, "linear")).body.id as string;
    await sqlRun(
      f.db,
      "INSERT INTO linear_app_revocation (organization_id, oauth_client_id, revoked_at) VALUES ('ORG1', 'C1', 1)",
    );
    expect(sourced(await f.installations(), "linear")).toMatchObject({
      status: "revoked",
      connection: { id, state: "revoked" },
    });
    const refused = await rejection(f.connections.read(f.shared, id, "https://api.linear.app"));
    expect((refused as ConnectionUnavailableError).reason).toBe("revoked");
    expect((await adopt(f, "linear")).status).toBe(409);
    const grants = grantsOf(f);
    const grant = {
      connectionId: id,
      destination: "planning" as const,
      operation: "linear.get_issue",
      resource: "T-ENG",
      modelProvider: "runner",
    };
    expect(await rejection(grants.grant("W1", grant))).toBeInstanceOf(Error);

    await sqlRun(f.db, "UPDATE linear_app_revocation SET restored_after = 2");
    expect(sourced(await f.installations(), "linear")?.connection?.state).toBe("active");
    expect((await adopt(f, "linear")).body.id).toBe(id);
    expect((await grants.grant("W1", grant)).connectionId).toBe(id);
  });

  test("Linear is active only with app evidence from this organization, never a person", async () => {
    const f = await fixture();
    const linear = async () => sourced(await f.installations(), "linear");
    await sqlRun(f.db, "UPDATE linear_session SET app_user_id = 'lin-maya'");
    expect(await linear()).toMatchObject({ status: "unverified", account: { id: null } });
    await sqlRun(
      f.db,
      "UPDATE linear_session SET app_user_id = 'app-paws', organization_id = 'ORGB'",
    );
    expect((await linear())?.status).toBe("mismatched");
    expect((await adopt(f, "linear")).status).toBe(409);
    await sqlRun(f.db, "DELETE FROM linear_session");
    expect((await linear())?.status).toBe("unverified");
    await sqlRun(f.db, "DELETE FROM secret WHERE name LIKE 'oauth-linear-%'");
    expect((await linear())?.status).toBe("missing");
  });

  test("another workspace's Linear organization or Slack team isn't its own, and nothing is missing silently", async () => {
    const f = await fixture();
    await sqlRun(
      f.db,
      "INSERT INTO workspace (id, linear_organization_id, name, created_at) VALUES ('W2', 'ORG2', 'Other', 1)",
    );
    await installSlack(f.db, f.home, "W2", "T0ONE");
    const views = await f.connections.installations({ workspaceId: "W2", memberId: null });
    expect(views.map((view) => view.status)).toEqual(["mismatched", "missing", "mismatched"]);
    for (const source of ["linear", "github", "slack"])
      expect((await adopt(f, source, "admin", "W2")).status).toBe(409);
  });

  test("a replaced Slack installation revokes the old reference, and Slack backs no read grant", async () => {
    const f = await fixture();
    const old = (await adopt(f, "slack")).body.id as string;
    const refused = await rejection(
      grantsOf(f).grant("W1", {
        connectionId: old,
        destination: "slack_channel",
        teamId: "T0ONE",
        channelId: "C0OTHER",
        operation: "slack.read_history",
        resource: "C0OTHER",
        modelProvider: "anthropic",
      }),
    );
    expect(refused.message).toBe("No such workspace connection.");
    const [row] = await sqlRows<{ version: number }>(
      f.db,
      "SELECT version FROM secret WHERE name = 'oauth-slack-W1'",
    );
    await installSlack(f.db, f.home, "W1", "T0TWO", Number(row!.version));
    expect(sourced(await f.installations(), "slack")).toMatchObject({
      externalInstallationId: "T0TWO",
      status: "active",
      scope: { channelId: null },
      connection: null,
    });
    expect(await f.connections.get(f.shared, old)).toMatchObject({ state: "revoked" });
    expect((await adopt(f, "slack")).body.id).not.toBe(old);
  });

  test("with the switch off nothing reads installations and the route is closed", async () => {
    const f = await fixture();
    let reads = 0;
    const c = openConnections({
      db: f.db,
      secretsDir: f.dir,
      enabled: async () => false,
      installed: async () => {
        reads++;
        return [];
      },
    });
    for (const attempt of [
      c.installations(f.shared),
      c.list(f.shared),
      c.reference(f.shared, { source: "linear", actorId: null }),
    ])
      expect(await rejection(attempt)).toBeInstanceOf(ConnectionsDisabledError);
    expect(reads).toBe(0);
    await writeExperimentalSettings(f.home, { slackAgent: false });
    expect((await f.call("/api/settings/connections"))!.status).toBe(404);
    expect((await adopt(f, "linear")).status).toBe(404);
    expect(await sqlRows(f.db, "SELECT * FROM connection")).toEqual([]);
  });

  test("only admins see installations or use one; members still see the connection", async () => {
    const f = await fixture();
    const id = (await adopt(f, "github")).body.id;
    const listed = await f.call("/api/settings/connections", "GET", "member");
    const body = (await listed!.json()) as { workspace: { id: string }[]; installations: [] };
    expect(body.installations).toEqual([]);
    expect(body.workspace.map((entry) => entry.id)).toEqual([id as string]);
    expect((await adopt(f, "linear", "member")).status).toBe(403);
    expect((await adopt(f, "jira")).status).toBe(404);
  });
});
