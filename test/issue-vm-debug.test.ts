import { expect, test } from "bun:test";
import { createLinearProjectIssues, type LinearClient } from "../packages/plugin-linear/src/linear";
import { linearSourceDefinition as linearDefinition } from "../packages/plugin-linear/src/linear/source";
import {
  createIssueVmDebug,
  ISSUE_VM_DEBUG_PATH,
  parseIssueVmDebugScope,
} from "../src/server/issue-vm-debug";
import { startDashboardFixture } from "./dashboard-fixture";
import { seed } from "./pglite-fixtures";
import { eq } from "drizzle-orm";
import {
  claimStandaloneWorkspace,
  hootItemState,
  linkIdentitySteps,
  memberSourceLinksSteps,
  type Q,
} from "../src/db";
import { issueWorkspaceBootstrap, workspaceTokenHash } from "../src/workspace";
import { tempStore } from "./pglite";

const scope = {
  workspaceId: "01KFHK0000RDQNVH54KG8FDVWT",
  organizationId: "10000000-0000-0000-0000-000000000001",
  teamId: "10000000-0000-0000-0000-000000000002",
  projectId: "10000000-0000-0000-0000-000000000003",
};

test("debug scope is disabled unless all trusted staging identifiers are valid", () => {
  expect(parseIssueVmDebugScope(undefined)).toBeNull();
  expect(parseIssueVmDebugScope("not json")).toBeNull();
  expect(parseIssueVmDebugScope(JSON.stringify({ ...scope, projectId: "*" }))).toBeNull();
  expect(parseIssueVmDebugScope(JSON.stringify({ ...scope, workspaceId: "*" }))).toBeNull();
  expect(parseIssueVmDebugScope(JSON.stringify({ ...scope, provider: "hetzner" }))).toBeNull();
  expect(parseIssueVmDebugScope(JSON.stringify(scope))).toEqual(scope);
});

test("debug checks the GitHub admin's current tracker link and fresh team membership", async () => {
  const { db, close } = await tempStore();
  try {
    const { workspaceId, organizationId, teamId } = scope;
    const { userId } = await claimStandaloneWorkspace(db, {
      tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, null, 1)),
      workspaceId,
      name: "Workspace",
      github: { id: 7, login: "ada", name: "Ada", email: "7+ada@users.noreply.github.com" },
      newUserId: "paws-admin",
      now: 2,
    });
    const installId = "install";
    await seed(db, (q) =>
      q.orm.insert(q.t.issueSourceInstall).values({
        id: installId,
        workspaceId,
        source: "linear",
        instance: "tracker",
        state: "connected",
        accountId: organizationId,
        connectedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    const linked = {
      userId: "tracker-user",
      organizationId,
      teamIds: [teamId],
      active: true,
      guest: false,
      admin: false,
    };
    let identity = linked;
    let removeDuringCheck = false;
    const reads: unknown[] = [];
    let issues = 0;
    const install = {
      workspaceId,
      instance: "tracker",
      connection: async () => ({ connected: true as const }),
      member: async (id: string, _signal?: AbortSignal, options?: { fresh?: boolean }) => {
        reads.push({ id, options });
        if (removeDuringCheck)
          await seed(db, (q) => q.orm.update(q.t.workspaceMember).set({ revokedAt: 3 }));
        return identity;
      },
      projectIssues: {
        status: async () => {
          issues++;
          return {
            id: "issue",
            identifier: "PAS-1",
            url: "https://linear.app/smoke/issue/PAS-1",
            state: "started",
            delegated: true,
          };
        },
      },
    };
    const active = {
      install,
      provider: install,
      source: {
        definition: linearDefinition,
        label: "Linear",
        member: (_workspaceId: string, ...args: Parameters<typeof install.member>) =>
          install.member(...args),
        testIssues: install.projectIssues.status,
      },
    };
    const debug = createIssueVmDebug({ store: db, scope, installs: () => [active] });
    const origin = "https://paws.test";
    const check = async () =>
      (
        await debug(
          new Request(origin + ISSUE_VM_DEBUG_PATH, {
            method: "POST",
            headers: { origin, "x-paws-csrf": "csrf", "content-type": "application/json" },
            body: JSON.stringify({ identifier: "PAS-1" }),
          }),
          {
            principal: {
              workspaceId,
              userId,
              role: "admin",
              authenticatedAt: 2,
              teamIds: [workspaceId],
            },
            origin,
            csrfToken: "csrf",
          },
          async () => [],
        )
      ).status;
    expect(await check()).toBe(403);
    expect(reads).toHaveLength(0);
    await db.transaction((q) =>
      linkIdentitySteps(q, {
        installId,
        workspaceId,
        userId,
        externalId: linked.userId,
        linkedBy: "connect",
        now: 2,
      }),
    );
    expect(await db.run((q) => memberSourceLinksSteps(q, workspaceId, userId))).toEqual([
      { installId, externalId: linked.userId },
    ]);
    expect(await check()).toBe(200);
    expect(reads).toEqual([{ id: linked.userId, options: { fresh: true } }]);
    for (const change of [
      { active: false },
      { guest: true },
      { teamIds: ["another-team"] },
      { organizationId: "another-org" },
      { userId: "another-user" },
    ]) {
      identity = { ...linked, ...change };
      expect(await check()).toBe(403);
    }
    identity = linked;
    removeDuringCheck = true;
    expect(await check()).toBe(403);
    expect(await check()).toBe(403);
    expect(issues).toBe(1);
  } finally {
    await close();
  }
});

test("debug preflight uses an authenticated, exact scoped Linear read and reports only authorized VM progress", async () => {
  const fixtureScope = { ...scope, organizationId: "org", teamId: "team" };
  let allow = true;
  let installed = true;
  let connected = true;
  let replaceDuringCheck = false;
  let revokedDuringRead = false;
  let workspaceId = "workspace";
  let issue = {
    id: "issue-a",
    identifier: "PAS-1",
    url: "https://linear.app/smoke/issue/PAS-1/smoke-test?ignore=true",
    state: { type: "started" },
    team: { id: fixtureScope.teamId },
    project: { id: scope.projectId },
    delegate: { id: "app" },
  };
  const calls: unknown[] = [];
  const fixture = await startDashboardFixture({
    issueVmDebug: (store) => {
      const tracker = createLinearProjectIssues({
        query: async (query: string, variables: unknown) => {
          if (!/^\s*query\b/.test(query)) throw new Error("debug must never mutate Linear");
          calls.push(variables);
          if (revokedDuringRead)
            await seed(store, (q) => q.orm.update(q.t.issueSourceInstall).set({ revokedAt: 9 }));
          return {
            viewer: { id: "app", app: true, organization: { id: fixtureScope.organizationId } },
            issues: { nodes: [issue] },
          };
        },
      } as LinearClient);
      const install = {
        workspaceId: "workspace",
        instance: "install-workspace",
        projectIssues: tracker,
        connection: async () =>
          connected
            ? { connected: true as const }
            : { connected: false as const, reason: "Disconnected" },
        member: async () => {
          if (replaceDuringCheck) installed = false;
          return {
            userId: "admin",
            organizationId: fixtureScope.organizationId,
            active: allow,
            admin: true,
            guest: false,
            teamIds: [fixtureScope.teamId],
          };
        },
      };
      const active = {
        install,
        provider: install,
        source: {
          definition: linearDefinition,
          label: "Linear",
          member: install.member,
          testIssues: (_workspaceId: string, ...args: Parameters<typeof tracker.status>) =>
            tracker.status(...args),
        },
      };
      return createIssueVmDebug({
        store,
        installs: (id) => (installed && id === install.workspaceId ? [active] : []),
        get scope() {
          return { ...fixtureScope, workspaceId };
        },
      });
    },
  });
  try {
    const url = fixture.origin + ISSUE_VM_DEBUG_PATH;
    const get = (cookie?: string) => fetch(url, { headers: cookie ? { cookie } : undefined });
    const post = (body: unknown, extra?: Record<string, string>) =>
      fetch(url, {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          cookie: fixture.adminCookie,
          origin: fixture.origin,
          "content-type": "application/json",
          "x-paws-csrf": fixture.adminCsrfToken,
          ...extra,
        },
      });

    await seed(fixture.db, (q) =>
      q.orm.insert(q.t.issueSourceInstall).values({
        id: "install",
        workspaceId: "workspace",
        source: "linear",
        instance: "install-workspace",
        state: "connected",
        accountId: fixtureScope.organizationId,
        connectedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    expect((await get()).status).toBe(401);
    expect((await get(fixture.cookie)).status).toBe(403);
    const asMember = { cookie: fixture.cookie, "x-paws-csrf": fixture.csrfToken };
    expect((await post({ identifier: "PAS-1" }, asMember)).status).toBe(403);
    workspaceId = "another-workspace";
    expect((await get(fixture.adminCookie)).status).toBe(404);
    workspaceId = "workspace";
    expect(await (await get(fixture.adminCookie)).json()).toEqual({
      enabled: true,
      tracker: "Linear",
    });
    expect((await post({ identifier: "PAS-1" }, { "x-paws-csrf": "wrong" })).status).toBe(403);
    expect((await post({ identifier: "PAS-1" }, { origin: "https://other.test" })).status).toBe(
      403,
    );
    expect((await post({ identifier: "PAS-1", provider: "hetzner" })).status).toBe(400);
    connected = false;
    expect((await post({ identifier: "PAS-1" })).status).toBe(404);
    connected = true;
    expect((await post({ identifier: "PAS-1" })).status).toBe(403);
    await fixture.db.transaction((q) =>
      linkIdentitySteps(q, {
        workspaceId,
        installId: "install",
        externalId: "admin",
        userId: "admin",
        linkedBy: "connect",
        now: 1,
      }),
    );
    replaceDuringCheck = true;
    expect((await post({ identifier: "PAS-1" })).status).toBe(404);
    expect(await (await get(fixture.adminCookie)).json()).toEqual({
      enabled: false,
      missing: expect.stringContaining("No connected tracker has test issues"),
    });
    replaceDuringCheck = false;
    installed = true;
    allow = false;
    expect((await post({ identifier: "PAS-1" })).status).toBe(403);
    expect(calls).toHaveLength(0);
    allow = true;

    const response = await post({ identifier: " pas-1 " });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      identifier: "PAS-1",
      url: "https://linear.app/smoke/issue/PAS-1/smoke-test?ignore=true",
      tracker: "Linear",
      delegated: true,
      pawsUrl: null,
      phase: null,
      sessionStartedAt: null,
    });
    expect(calls).toEqual([
      {
        filter: {
          team: { id: { eq: fixtureScope.teamId }, key: { eq: "PAS" } },
          project: { id: { eq: scope.projectId } },
          number: { eq: 1 },
        },
      },
    ]);
    issue = { ...issue, project: { id: "other-project" } };
    expect((await post({ identifier: "PAS-1" })).status).toBe(404);
    issue = {
      ...issue,
      project: { id: scope.projectId },
      url: "https://linear.app.test/issue/PAS-1",
    };
    expect((await post({ identifier: "PAS-1" })).status).toBe(404);
    issue = { ...issue, url: "https://linear.app/smoke/issue/PAS-1" };

    const now = Date.now();
    await seed(
      fixture.db,
      (q) =>
        q.orm
          .update(q.t.linearSession)
          .set({ issueId: issue.id })
          .where(eq(q.t.linearSession.sessionId, "session-other")),
      (q) =>
        q.orm.insert(q.t.issueVm).values({
          id: "vm-test",
          workspaceId: "workspace",
          itemId: "PAS-3",
          memberUserId: "admin",
          provider: "hetzner",
          state: "creating",
          stateAt: now,
          createdAt: now,
          operation: "create",
          generation: 1,
          providerProgress: { generation: 1, operation: "create", stage: "booting", at: now },
        }),
    );
    expect(await (await post({ identifier: "PAS-1" })).json()).toMatchObject({
      pawsUrl: null,
      phase: null,
    });
    await seed(
      fixture.db,
      (q) =>
        q.orm
          .update(q.t.linearSession)
          .set({ issueId: null })
          .where(eq(q.t.linearSession.sessionId, "session-other")),
      (q) =>
        q.orm
          .update(q.t.linearSession)
          .set({ issueId: issue.id })
          .where(eq(q.t.linearSession.sessionId, "session-mine")),
    );
    expect(await (await post({ identifier: "PAS-1" })).json()).toMatchObject({
      pawsUrl: "/dashboard/issues/PAS-1",
      sessionStartedAt: 0,
      phase: { phase: "booting", provider: "hetzner", since: now, detail: null },
    });
    const plugin = (id: string, workspace: string) => (q: Q) =>
      q.orm.insert(q.t.workItem).values({
        id,
        delegationId: id,
        sessionId: id,
        issueProvider: "linear",
        teamId: fixtureScope.teamId,
        issueExternalId: issue.id,
        issueKey: "PAS-1",
        issueInstance: `install-${workspace}`,
        title: "Plugin work",
        state: workspace === "workspace" ? "running" : "completed",
        branchName: `paws/${id}`,
        position: 0,
        version: 0,
        createdAt: 5,
      });
    const start = (itemId: string, workspace: string) => (q: Q) =>
      q.orm.insert(q.t.workStart).values({
        itemId,
        workspaceId: workspace,
        idempotencyKey: itemId,
        mode: "code",
        repository: null,
        needsApproval: 0,
        proposedBy: "admin",
        proposedAt: 5,
      });
    await seed(
      fixture.db,
      (q) =>
        q.orm
          .update(q.t.linearSession)
          .set({ issueId: null })
          .where(eq(q.t.linearSession.sessionId, "session-mine")),
      (q) =>
        q.orm.insert(q.t.workspace).values({
          id: "elsewhere",
          linearOrganizationId: "org-elsewhere",
          name: "Elsewhere",
          createdAt: 1,
        }),
      plugin("plugin-elsewhere", "elsewhere"),
      start("plugin-elsewhere", "elsewhere"),
    );
    expect(await (await post({ identifier: "PAS-1" })).json()).toMatchObject({ pawsUrl: null });
    await seed(fixture.db, plugin("plugin-mine", "workspace"), start("plugin-mine", "workspace"));
    expect(await (await post({ identifier: "PAS-1" })).json()).toMatchObject({
      pawsUrl: "/dashboard/issues/PAS-1",
      sessionStartedAt: 5,
    });
    revokedDuringRead = true;
    expect((await post({ identifier: "PAS-1" })).status).toBe(404);
    const hoot = { ...fixtureScope, id: issue.id };
    expect(await hootItemState(fixture.db, hoot)).toBe("running");
    expect(await hootItemState(fixture.db, { ...hoot, organizationId: "org-none" })).toBeNull();
  } finally {
    await fixture.close();
  }
});
