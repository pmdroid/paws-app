import { and, asc, eq, like, or } from "drizzle-orm";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  auditWorkspaceAccess,
  consumeWorkspaceBootstrap,
  changeLinearTeamAccess,
  bindWorkItemRepository,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  replaceWorkspaceRepositories,
  saveArtifact,
  MEMBERSHIP_BACKSTOP_MS,
  syncWorkspaceMember,
  workspaceMember,
} from "../../src/db";
import { useMemorySettings } from "../../src/config";
import { createLinearMembershipReads } from "../../src/linear";
import { startServer } from "../../src/server";
import { fakeSkillResolver } from "../../src/skills";
import {
  createWorkspaceAccess,
  issueWorkspaceBootstrap,
  issueWorkspaceSession,
  workspaceId,
  workspaceTokenHash,
  WORKSPACE_COOKIE,
  type WorkspaceAccess,
} from "../../src/workspace";
import { tempStore } from "../pglite";

export async function probeWorkspaceAuthorization(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  mkdirSync(root, { recursive: true });
  useMemorySettings(root);
  const { db, close } = await tempStore();
  const now = Date.now();
  const ownerId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const memberId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "member",
    name: "Member",
    email: "member@example.invalid",
  });
  const adminId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "administrator",
    name: "Workspace administrator",
    email: "administrator@example.invalid",
  });
  const workspace = { id: workspaceId(), organizationId: "org", name: "Workspace" };
  const updateMember = (
    userId: string,
    values: { role?: string; manualRole?: string; checkedAt?: number },
  ) =>
    db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workspaceMember)
          .set(values)
          .where(
            and(
              eq(q.t.workspaceMember.workspaceId, workspace.id),
              eq(q.t.workspaceMember.userId, userId),
            ),
          ),
      ),
    );
  await consumeWorkspaceBootstrap(db, {
    ...workspace,
    userId: ownerId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  await syncWorkspaceMember(db, {
    workspaceId: workspace.id,
    userId: memberId,
    role: "member",
    active: true,
    teamIds: ["team-a"],
    now,
  });
  await syncWorkspaceMember(db, {
    workspaceId: workspace.id,
    userId: adminId,
    role: "admin",
    active: true,
    teamIds: ["team-a"],
    now,
  });
  const owner = await issueWorkspaceSession(db, {
    workspaceId: workspace.id,
    userId: ownerId,
    now,
  });
  let member = await issueWorkspaceSession(db, {
    workspaceId: workspace.id,
    userId: memberId,
    now,
  });
  const admin = await issueWorkspaceSession(db, {
    workspaceId: workspace.id,
    userId: adminId,
    now,
  });
  const oldOwner = await issueWorkspaceSession(db, {
    workspaceId: workspace.id,
    userId: ownerId,
    now: now - 2 * 24 * 60 * 60_000,
  });
  for (const [id, organizationId, teamId] of [
    ["own", "org", "team-a"],
    ["other-team", "org", "team-b"],
    ["unmapped-repo", "org", "team-a"],
    ["foreign", "foreign-org", "team-a"],
    ["other-installation", "org", "team-a"],
    ["unknown", null, null],
  ]) {
    const item = await insertQueuedItem(db, {
      id: id!,
      sessionKey: `session-${id}`,
      title: `${id} private content`,
    });
    if (organizationId !== null)
      await recordLinearInstallation(db, {
        sessionId: item.sessionKey!,
        organizationId: organizationId!,
        teamId: teamId!,
        appUserId: "app",
        oauthClientId: id === "other-installation" ? "foreign-client" : "client",
        observedAtMs: now,
      });
  }
  for (const [id, repo] of [
    ["own", "allowed"],
    ["unmapped-repo", "private"],
  ])
    await bindWorkItemRepository(db, id!, {
      owner: "fixture",
      repo: repo!,
      remoteUrl: `https://example.invalid/fixture/${repo}`,
    });
  await replaceWorkspaceRepositories(db, {
    workspaceId: workspace.id,
    actorId: ownerId,
    repositories: [{ repository: "fixture/allowed", teamId: "team-a" }],
    now,
  });
  const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  for (const [index, itemId] of ["own", "foreign"].entries())
    await saveArtifact(
      db,
      {
        id: ids[index]!,
        itemId,
        runId: "fixture-run",
        path: "fixture.txt",
        displayName: `${itemId}.txt`,
        mimeType: "text/plain",
        sizeBytes: 5,
        sha256: "a".repeat(64),
        state: "pending",
        assetUrl: null,
      },
      now,
    );
  const ready = Promise.withResolvers<WorkspaceAccess>();
  const reads: string[] = [];
  let membershipFailure = false;
  const runnerCalls: { userId: string; workspaceId: string }[] = [];
  let enrollments = 0;
  let memberTeams = ["team-a"];
  let guest = false;
  let memberReadBarrier: { entered: () => void; wait: Promise<void> } | undefined;
  const server = startServer({
    hostname: "127.0.0.1",
    port: 0,
    db,
    webhooks: false,
    statusEnv: {},
    workspaceAccess: ready.promise,
    runnerHostEnrollment: async (request) => {
      enrollments++;
      return Response.json({ enrollment: request.method }, { status: 202 });
    },
    runnerControl: async (_request, principal) => {
      runnerCalls.push({ userId: principal.userId, workspaceId: principal.workspaceId });
      return Response.json({ ok: true });
    },
    agentSettings: {
      home: root,
    },
    skillSettings: { root: join(root, "skills"), resolver: fakeSkillResolver() },
    readLinearArtifact: async (id) => {
      reads.push(id);
      return {
        bytes: new TextEncoder().encode("proof"),
        mimeType: "text/plain",
        displayName: "fixture.txt",
      };
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const access = createWorkspaceAccess({
    store: db,
    publicUrl: origin,
    clientId: "client",
    installedOrganization: { id: "org", name: "Workspace" },
    verifyTeam: async (id) => id === "team-a" || id === "team-b",
    memberships: createLinearMembershipReads({
      async query(_query, variables) {
        if (membershipFailure) throw new Error("Linear unavailable");
        const result = {
          viewer: { app: true, organization: { id: "org" } },
          user: {
            id: variables?.["id"],
            active: true,
            guest: variables?.["id"] === "member" && guest,
            admin: false,
            organization: { id: "org" },
            teams: {
              nodes: (variables?.["id"] === "member" ? memberTeams : ["team-a"]).map((id) => ({
                id,
              })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        };
        if (variables?.["id"] === "member" && memberReadBarrier !== undefined) {
          const barrier = memberReadBarrier;
          memberReadBarrier = undefined;
          barrier.entered();
          await barrier.wait;
        }
        return result;
      },
    }),
  });
  ready.resolve(access);
  const headers = (session: typeof owner) => ({
    cookie: `${WORKSPACE_COOKIE}=${session.token}`,
    origin,
    "x-paws-csrf": session.session.csrfToken,
    "content-type": "application/json",
  });
  try {
    for (let index = 0; index < 105; index++)
      await auditWorkspaceAccess(db, {
        workspaceId: workspace.id,
        userId: ownerId,
        action: "fixture.changed",
        subject: `record-${index}`,
        now,
      });
    await auditWorkspaceAccess(db, {
      workspaceId: null,
      userId: null,
      action: "fixture.changed",
      subject: "outside-workspace",
      now,
    });
    const auditResponse = await fetch(`${origin}/api/workspaces/audit`, {
      headers: headers(owner),
    });
    const history = (await auditResponse.json().catch(() => ({}))) as {
      entries?: { id: number; actorId: string | null; actorName: string | null; subject: string }[];
      nextBefore?: number | null;
    };
    const entries = history.entries ?? [];
    observe(
      "admins read bounded workspace audit history with actors and a stable older cursor",
      auditResponse.status === 200 &&
        auditResponse.headers.get("cache-control") === "no-store" &&
        entries.length === 50 &&
        entries.every((entry) => entry.actorId === ownerId && entry.actorName === "Owner") &&
        entries[0]?.subject === "record-104" &&
        history.nextBefore === entries.at(-1)?.id,
      { status: auditResponse.status, entries: entries.length, nextBefore: history.nextBefore },
    );
    if (history.nextBefore !== undefined && history.nextBefore !== null) {
      await auditWorkspaceAccess(db, {
        workspaceId: workspace.id,
        userId: ownerId,
        action: "fixture.changed",
        subject: "newer-than-first-page",
        now,
      });
      const older = (await (
        await fetch(`${origin}/api/workspaces/audit?before=${history.nextBefore}`, {
          headers: headers(owner),
        })
      ).json()) as typeof history;
      observe(
        "audit pagination excludes concurrent newer entries without repeating a row",
        older.entries?.length === 50 &&
          older.entries.every((entry) => entry.id < history.nextBefore!) &&
          older.entries[0]?.subject === "record-54",
        { first: older.entries?.[0], count: older.entries?.length },
      );
    }
    const auditStatuses = await Promise.all(
      [
        fetch(`${origin}/api/workspaces/audit`, { headers: headers(admin) }),
        fetch(`${origin}/api/workspaces/audit`, { headers: headers(member) }),
        fetch(`${origin}/api/workspaces/audit`),
        fetch(`${origin}/api/workspaces/audit?workspaceId=another-workspace`, {
          headers: headers(owner),
        }),
        fetch(`${origin}/api/workspaces/audit?before=1e3`, { headers: headers(owner) }),
        fetch(`${origin}/api/workspaces/audit`, { method: "PUT", headers: headers(owner) }),
      ].map(async (response) => (await response).status),
    );
    observe(
      "audit reads admit administrators and reject members, anonymous, cross-workspace and invalid requests",
      auditStatuses.join() === "200,403,401,403,400,405",
      auditStatuses,
    );
    const anonymous = await fetch(`${origin}/api/issues`);
    const ownerResponse = await fetch(`${origin}/api/issues`, { headers: headers(owner) });
    const ownerIssues = (await ownerResponse.json()) as { issues: { id: string }[] };
    const memberResponse = await fetch(`${origin}/api/issues`, { headers: headers(member) });
    const memberIssues = (await memberResponse.json()) as typeof ownerIssues;
    observe(
      "dashboard APIs require a browser session and exclude other workspaces and unknown ownership",
      anonymous.status === 401 &&
        ownerIssues.issues
          .map((item) => item.id)
          .sort()
          .join() === "other-team,own" &&
        memberIssues.issues.map((item) => item.id).join() === "own",
      {
        anonymous: anonymous.status,
        ownerItems: ownerIssues.issues.map((item) => item.id),
        memberItems: memberIssues.issues.map((item) => item.id),
      },
    );
    const retired = await Promise.all(
      ["/api/status", "/api/status?slices=items", "/api/status/items/own"].map(
        async (path) => (await fetch(`${origin}${path}`, { headers: headers(owner) })).status,
      ),
    );
    observe(
      "the retired status snapshot API answers 404 for a signed-in owner",
      retired.every((status) => status === 404),
      { retired },
    );
    observe(
      "authenticated dashboard data has no public CORS grant",
      ownerResponse.headers.get("access-control-allow-origin") === null,
      { cors: ownerResponse.headers.get("access-control-allow-origin") },
    );
    const crossWorkspace = await fetch(`${origin}/api/overview?workspaceId=another-workspace`, {
      headers: headers(owner),
    });
    const crossWorkspaceMembers = await fetch(
      `${origin}/api/workspaces/members?workspaceId=another-workspace`,
      { headers: headers(owner) },
    );
    observe(
      "a caller cannot switch workspace through request parameters",
      crossWorkspace.status === 403 && crossWorkspaceMembers.status === 403,
      { dashboard: crossWorkspace.status, members: crossWorkspaceMembers.status },
    );
    const ownArtifact = await fetch(`${origin}/api/linear/artifacts/${ids[0]}`, {
      headers: headers(member),
    });
    const foreignArtifact = await fetch(`${origin}/api/linear/artifacts/${ids[1]}`, {
      headers: headers(member),
    });
    observe(
      "foreign artifact IDs are denied before their bytes are read",
      ownArtifact.status === 200 && foreignArtifact.status === 404 && reads.join() === ids[0],
      { own: ownArtifact.status, foreign: foreignArtifact.status, reads },
    );
    const settings = await fetch(`${origin}/api/settings/agents`, { headers: headers(member) });
    const memberSettings = await settings.json();
    const probe = await fetch(`${origin}/api/settings/agents/test`, {
      method: "POST",
      headers: headers(member),
      body: JSON.stringify({ profile: { agent: "claude", model: null } }),
    });
    observe(
      "members can read only failover context and cannot invoke host credential probes",
      settings.status === 200 &&
        Bun.deepEquals(memberSettings, { failoverContext: "note" }) &&
        probe.status === 403,
      { settings: settings.status, probe: probe.status },
    );
    const skills = (session: typeof owner, body?: unknown) =>
      fetch(`${origin}/api/settings/skills`, {
        headers: headers(session),
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
    const impeccable = { kind: "npm", package: "impeccable" };
    const skillStatuses = [
      (await skills(member)).status,
      (await skills(member, { action: "add", source: impeccable })).status,
      (await skills(admin, { action: "add", source: impeccable, name: "impeccable" })).status,
      (await skills(admin, { action: "update", name: "impeccable" })).status,
      (await skills(owner, { action: "remove", name: "impeccable" })).status,
      (await fetch(`${origin}/api/settings/agents`, { headers: headers(admin) })).status,
    ];
    const skillAudit = await db.run((q) => {
      const audit = q.t.workspaceAccessAudit;
      return q.all(
        q.orm
          .select({ userId: audit.userId, action: audit.action, subject: audit.subject })
          .from(audit)
          .where(
            and(
              eq(audit.workspaceId, workspace.id),
              or(like(audit.action, "settings.skill.%"), eq(audit.subject, "/api/settings/skills")),
            ),
          )
          .orderBy(asc(audit.id)),
      );
    });
    observe(
      "only admins change skills, and every skill change is audited",
      JSON.stringify(skillStatuses) === JSON.stringify([403, 403, 200, 200, 200, 200]) &&
        JSON.stringify(skillAudit) ===
          JSON.stringify([
            { userId: memberId, action: "access.denied", subject: "/api/settings/skills" },
            { userId: memberId, action: "access.denied", subject: "/api/settings/skills" },
            {
              userId: adminId,
              action: "settings.skill.add",
              subject: "Added skill impeccable 1.0.0 from npm impeccable for Claude, Codex, Grok",
            },
            {
              userId: adminId,
              action: "settings.skill.update",
              subject: "Updated skill impeccable 1.0.0 → 1.1.0",
            },
            {
              userId: ownerId,
              action: "settings.skill.remove",
              subject: "Removed skill impeccable 1.1.0",
            },
          ]),
      { skillStatuses, skillAudit },
    );
    const adminRoutes = [
      "/api/settings/merging",
      "/api/settings/hooks",
      "/api/settings/skills",
      "/api/settings/checkout",
      "/api/workspaces/members",
      "/api/workspaces/audit",
    ];
    const routeStatuses = async (session: typeof owner) =>
      Promise.all(
        adminRoutes.map(
          async (path) => (await fetch(`${origin}${path}`, { headers: headers(session) })).status,
        ),
      );
    const adminStatuses = await routeStatuses(admin);
    const memberStatuses = await routeStatuses(member);
    observe(
      "an admin uses every former owner route and a member gets 403 on each",
      adminStatuses.every((status) => status !== 401 && status !== 403) &&
        memberStatuses.every((status) => status === 403),
      { adminStatuses, memberStatuses },
    );
    const mergingBody = JSON.stringify({
      default: { order: "queue", mainMoved: "ci" },
      repositories: {
        "fixture/allowed": {
          packages: ["apps/*"],
          reviewApps: ["review-app"],
          suggestedFindings: true,
        },
      },
      projects: { project: { lane: "repository" } },
    });
    const saveMerging = (session: typeof owner) =>
      fetch(`${origin}/api/settings/merging`, {
        method: "PUT",
        headers: {
          ...headers(session),
          "content-type": "application/json",
          "x-paws-csrf": session.session.csrfToken,
        },
        body: mergingBody,
      });
    const memberMerging = await saveMerging(member);
    const adminMerging = await saveMerging(admin);
    const mergingRead = await fetch(`${origin}/api/settings/merging`, { headers: headers(admin) });
    observe(
      "only an authenticated workspace admin can save merging repository and project settings",
      memberMerging.status === 403 &&
        adminMerging.status === 200 &&
        JSON.stringify(((await mergingRead.json()) as { repositories: unknown }).repositories) ===
          JSON.stringify(JSON.parse(mergingBody).repositories),
      { member: memberMerging.status, admin: adminMerging.status },
    );
    const memberRead = await fetch(`${origin}/api/workspaces/repositories`, {
      headers: headers(member),
    });
    const memberWrite = await fetch(`${origin}/api/workspaces/repositories`, {
      method: "PUT",
      headers: headers(member),
      body: JSON.stringify({ repositories: [] }),
    });
    const adminRead = await fetch(`${origin}/api/workspaces/repositories`, {
      headers: headers(admin),
    });
    observe(
      "a member gets 403 reading or changing the workspace repositories and an admin reads them",
      memberRead.status === 403 && memberWrite.status === 403 && adminRead.status === 200,
      { read: memberRead.status, write: memberWrite.status, admin: adminRead.status },
    );
    const stale = await fetch(`${origin}/api/workspaces/members`, {
      method: "PUT",
      headers: headers(oldOwner),
      body: JSON.stringify({ userId: memberId, role: "admin" }),
    });
    observe("an admin signed in days ago can still change workspace roles", stale.status === 200, {
      status: stale.status,
    });
    const missingCsrf = await fetch(`${origin}/api/workspaces/members`, {
      method: "PUT",
      headers: { cookie: headers(owner).cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ userId: memberId, role: "admin" }),
    });
    const changed = await fetch(`${origin}/api/workspaces/members`, {
      method: "PUT",
      headers: headers(owner),
      body: JSON.stringify({ userId: memberId, role: "member" }),
    });
    const demotedAdmin = await fetch(`${origin}/api/workspaces/members`, {
      method: "PUT",
      headers: headers(owner),
      body: JSON.stringify({ userId: adminId, role: "member" }),
    });
    const lastAdmin = await fetch(`${origin}/api/workspaces/members`, {
      method: "PUT",
      headers: headers(owner),
      body: JSON.stringify({ userId: ownerId, role: "member" }),
    });
    const lastAdminError = ((await lastAdmin.json()) as { error: string }).error;
    const formerRoles = await Promise.all(
      ["owner", "observer"].map(
        async (role) =>
          (
            await fetch(`${origin}/api/workspaces/members`, {
              method: "PUT",
              headers: headers(owner),
              body: JSON.stringify({ userId: memberId, role }),
            })
          ).status,
      ),
    );
    observe(
      "admin administration enforces CSRF, takes only admin or member, and keeps an active admin",
      missingCsrf.status === 403 &&
        changed.status === 200 &&
        demotedAdmin.status === 200 &&
        lastAdmin.status === 400 &&
        lastAdminError === "The workspace must keep an active admin." &&
        (await workspaceMember(db, workspace.id, ownerId))?.role === "admin" &&
        formerRoles.join() === "400,400",
      {
        missingCsrf: missingCsrf.status,
        changed: changed.status,
        demotedAdmin: demotedAdmin.status,
        lastAdmin: lastAdmin.status,
        lastAdminError,
        formerRoles,
      },
    );
    await updateMember(adminId, { role: "admin", manualRole: "admin" });
    const unmapped = await fetch(`${origin}/api/workspaces/repositories`, {
      method: "PUT",
      headers: headers(owner),
      body: JSON.stringify({
        repositories: [{ repository: "fixture/private", teamId: "foreign" }],
      }),
    });
    const mapped = await fetch(`${origin}/api/workspaces/repositories`, {
      method: "PUT",
      headers: headers(owner),
      body: JSON.stringify({ repositories: [{ repository: "fixture/private", teamId: "team-a" }] }),
    });
    const remapped = (await (
      await fetch(`${origin}/api/issues`, { headers: headers(owner) })
    ).json()) as typeof ownerIssues;
    observe(
      "repository scope changes only after an admin maps a verified Linear team",
      unmapped.status === 400 &&
        mapped.status === 200 &&
        remapped.issues
          .map((item) => item.id)
          .sort()
          .join() === "other-team,unmapped-repo",
      {
        rejected: unmapped.status,
        saved: mapped.status,
        items: remapped.issues.map((item) => item.id),
      },
    );
    const ownerPage = await fetch(`${origin}/dashboard/`, { headers: headers(owner) });
    const pageCsrf = (await ownerPage.text()).match(/name="paws-csrf" content="([^"]+)"/)?.[1];
    const pageAction = await fetch(`${origin}/api/settings/agents`, {
      method: "PUT",
      headers: {
        ...headers(owner),
        "content-type": "application/json",
        "x-paws-csrf": pageCsrf ?? "",
      },
      body: JSON.stringify({
        defaults: {
          implementer: { agent: "claude", model: null },
          reviewer: { agent: "codex", model: null },
        },
      }),
    });
    observe(
      "authenticated status HTML supplies the session CSRF accepted by admin settings",
      pageCsrf === owner.session.csrfToken && pageAction.status === 200,
      {
        matchingSessionCsrf: pageCsrf === owner.session.csrfToken,
        status: pageAction.status,
      },
    );
    const outageSession = await issueWorkspaceSession(db, {
      workspaceId: workspace.id,
      userId: ownerId,
      now,
    });
    await updateMember(ownerId, { checkedAt: now - MEMBERSHIP_BACKSTOP_MS - 60_000 });
    membershipFailure = true;
    const outagePage = await fetch(`${origin}/dashboard/`, { headers: headers(outageSession) });
    const outageCsrf = (await outagePage.text()).match(/name="paws-csrf" content="([^"]+)"/)?.[1];
    const outageData = await fetch(`${origin}/api/issues`, { headers: headers(outageSession) });
    const outageLogout = await fetch(`${origin}/api/auth/logout`, {
      method: "POST",
      headers: { ...headers(outageSession), "x-paws-csrf": outageCsrf ?? "" },
    });
    membershipFailure = false;
    await updateMember(ownerId, { checkedAt: now });
    observe(
      "a dashboard reload during a Linear outage supplies logout CSRF while data stays closed",
      outagePage.status === 200 && outageData.status === 503 && outageLogout.status === 200,
      { page: outagePage.status, data: outageData.status, logout: outageLogout.status },
    );
    const enrollment = await fetch(`${origin}/api/runner-enrollments`, { method: "POST" });
    const noPrincipal = await fetch(`${origin}/api/runners`);
    const noCsrf = await fetch(`${origin}/api/runners/approve`, {
      method: "POST",
      headers: { cookie: headers(owner).cookie, origin },
    });
    const runner = await fetch(`${origin}/api/runners`, { headers: headers(owner) });
    observe(
      "runner approval receives only a verified principal while enrollment has its own exact route",
      enrollment.status === 202 &&
        enrollments === 1 &&
        noPrincipal.status === 401 &&
        noCsrf.status === 403 &&
        runner.status === 200 &&
        runnerCalls.length === 1 &&
        runnerCalls[0]?.userId === ownerId &&
        runnerCalls[0]?.workspaceId === workspace.id,
      {
        enrollment: enrollment.status,
        anonymous: noPrincipal.status,
        noCsrf: noCsrf.status,
        runner: runner.status,
        runnerCalls,
      },
    );
    guest = true;
    const guestPromotion = await fetch(`${origin}/api/workspaces/members`, {
      method: "PUT",
      headers: headers(owner),
      body: JSON.stringify({ userId: memberId, role: "admin" }),
    });
    const guestError = ((await guestPromotion.json()) as { error: string }).error;
    const guestSession = await fetch(`${origin}/api/issues`, { headers: headers(member) });
    observe(
      "an admin cannot give a verified Linear guest a role, and the guest loses access",
      guestPromotion.status === 400 &&
        guestError === "Linear guests can't use Paws." &&
        (await workspaceMember(db, workspace.id, memberId))?.active === false &&
        guestSession.status === 401,
      { status: guestPromotion.status, error: guestError, session: guestSession.status },
    );
    guest = false;
    memberTeams = [];
    await access.refreshMemberships();
    member = await issueWorkspaceSession(db, {
      workspaceId: workspace.id,
      userId: memberId,
      now,
    });
    const refreshed = (await (
      await fetch(`${origin}/api/issues`, { headers: headers(member) })
    ).json()) as typeof ownerIssues;
    const refreshedSession = (await (
      await fetch(`${origin}/api/auth/session`, { headers: headers(member) })
    ).json()) as { role: string; teamIds: string[] };
    observe(
      "forced membership sync removes team visibility immediately while retaining manual roles",
      refreshed.issues.length === 0 &&
        refreshedSession.teamIds.length === 0 &&
        refreshedSession.role === "member",
      { items: refreshed.issues, teamIds: refreshedSession.teamIds, role: refreshedSession.role },
    );
    const invalidRole = await fetch(`${origin}/api/workspaces/members`, {
      method: "PUT",
      headers: headers(owner),
      body: JSON.stringify({ userId: memberId, role: ["admin"] }),
    });
    const invalidRoleBody = (await invalidRole.json()) as { error: string };
    observe(
      "role settings reject non-string roles before database binding",
      invalidRole.status === 400 && invalidRoleBody.error === "Choose a workspace member and role.",
      { status: invalidRole.status, error: invalidRoleBody.error },
    );
    await Bun.sleep(2);
    const restoredOverride = await fetch(`${origin}/api/workspaces/members`, {
      method: "PUT",
      headers: headers(owner),
      body: JSON.stringify({ userId: memberId, role: "admin" }),
    });
    await access.refreshMemberships();
    const restoredOverrideSession = (await (
      await fetch(`${origin}/api/auth/session`, { headers: headers(member) })
    ).json()) as { role: string };
    observe(
      "a new manual role replaces the preserved override and survives verified membership sync",
      restoredOverride.status === 200 && restoredOverrideSession.role === "admin",
      { status: restoredOverride.status, role: restoredOverrideSession.role },
    );
    const pendingMembership = Promise.withResolvers<void>();
    const releaseMembership = Promise.withResolvers<void>();
    memberReadBarrier = {
      entered: pendingMembership.resolve,
      wait: releaseMembership.promise,
    };
    const delayedPromotion = fetch(`${origin}/api/workspaces/members`, {
      method: "PUT",
      headers: headers(owner),
      body: JSON.stringify({ userId: memberId, role: "admin" }),
    });
    await pendingMembership.promise;
    guest = true;
    await syncWorkspaceMember(db, {
      workspaceId: workspace.id,
      userId: memberId,
      role: "member",
      active: false,
      teamIds: [],
      now: Date.now(),
    });
    releaseMembership.resolve();
    const stalePromotion = await delayedPromotion;
    const cappedMember = (await workspaceMember(db, workspace.id, memberId))!;
    observe(
      "a delayed promotion cannot restore a member a newer sync found to be a guest",
      stalePromotion.status === 400 && !cappedMember.active,
      { status: stalePromotion.status, active: cappedMember.active },
    );
    const ownerReadStarted = Promise.withResolvers<void>();
    const ownerReadRelease = Promise.withResolvers<void>();
    memberReadBarrier = { entered: ownerReadStarted.resolve, wait: ownerReadRelease.promise };
    guest = false;
    const beforeDemotion = (await workspaceMember(db, workspace.id, memberId))!;
    await Bun.sleep(2);
    const demotedWrite = fetch(`${origin}/api/workspaces/members`, {
      method: "PUT",
      headers: headers(owner),
      body: JSON.stringify({ userId: memberId, role: "admin" }),
    });
    await ownerReadStarted.promise;
    await updateMember(ownerId, { role: "member" });
    ownerReadRelease.resolve();
    const deniedOwner = await demotedWrite;
    const afterDemotion = (await workspaceMember(db, workspace.id, memberId))!;
    observe(
      "an admin demoted during membership lookup cannot mutate the target membership",
      deniedOwner.status === 400 &&
        afterDemotion.checkedAt === beforeDemotion.checkedAt &&
        afterDemotion.role === beforeDemotion.role &&
        afterDemotion.teamIds.join() === beforeDemotion.teamIds.join(),
      {
        status: deniedOwner.status,
        before: beforeDemotion.checkedAt,
        after: afterDemotion.checkedAt,
      },
    );
    await syncWorkspaceMember(db, {
      workspaceId: workspace.id,
      userId: ownerId,
      active: true,
      role: "member",
      teamIds: ["team-a"],
      now: Date.now() + 2,
    });
    await updateMember(ownerId, { role: "admin" });
    await changeLinearTeamAccess(db, {
      eventKey: "fixture-team-removal",
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      createdAtMs: now + 1,
      canAccessAllPublicTeams: true,
      addedTeamIds: [],
      removedTeamIds: ["team-a"],
    });
    const withdrawn = (await (
      await fetch(`${origin}/api/issues`, { headers: headers(owner) })
    ).json()) as typeof ownerIssues;
    observe(
      "verified app team access removal hides its historical data even from workspace admins",
      withdrawn.issues.map((item) => item.id).join() === "other-team",
      { items: withdrawn.issues.map((item) => item.id) },
    );
  } finally {
    writeFileSync(
      join(root, "audit.json"),
      JSON.stringify(
        await db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit))),
        null,
        2,
      ),
    );
    await server.stop(true);
    await close();
  }
}
