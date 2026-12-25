import { migratedHome } from "../helpers";
import { eq } from "drizzle-orm";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { request } from "node:https";
import { startPaws } from "../../src/index";
import { FakeClock, JOB_KIND } from "../../src/core";
import {
  putWorkspaceUser,
  consumeWorkspaceBootstrap,
  syncWorkspaceMember,
  workspaceMember,
  getWorkItem,
  insertQueuedItem,
  beginImplementRun,
  applyWorkItemEvent,
  JobLoop,
  OutboxDispatcher,
  listJobs,
  ensureLinearSession,
  recordLinearInstallation,
  listPendingLinearTurns,
  saveDependencySnapshotSteps,
} from "../../src/db";
import {
  createWorkspaceAccess,
  issueWorkspaceBootstrap,
  workspaceTokenHash,
} from "../../src/workspace";
import {
  createFakeTracker,
  parseAgentEvent,
  type AcceptedLinearEvent,
  type LinearMemberIdentity,
} from "../../src/linear";
import type { IntakeDecision } from "../../src/core";
import { attachOrchestrator } from "../../src/loop";
import { getQuestion } from "../../src/questions";
import { tempStore } from "../pglite";
import { answerQuestionPg, openQuestionPg } from "../questions";

type Observe = (name: string, passed: boolean, observed: unknown) => void;

export async function probeWorkspaceLinearActions(root: string, observe: Observe) {
  await probeWorkspaceLinearDirect(root, observe);
  await probeWorkspaceLinearHttps(join(root, "https"), observe);
}

export async function probeWorkspaceLinearDirect(root: string, observe: Observe) {
  mkdirSync(root, { recursive: true });
  const { db, close } = await tempStore();
  let now = Date.now();
  const ownerId = await putWorkspaceUser(db, {
    id: "owner",
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  await consumeWorkspaceBootstrap(db, {
    id: "workspace",
    organizationId: "org",
    name: "Workspace",
    userId: ownerId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  for (const [id, role, active, teams] of [
    ["inactive", "member", false, ["team"]],
    ["member", "member", true, ["team"]],
    ["owner", "member", true, ["team"]],
  ] as const) {
    await putWorkspaceUser(db, {
      id,
      linearUserId: id,
      name: id,
      email: `${id}@example.invalid`,
    });
    await syncWorkspaceMember(db, {
      workspaceId: "workspace",
      userId: id,
      active,
      role,
      teamIds: teams,
      now,
    });
  }
  const identities = new Map<string, LinearMemberIdentity>();
  const identity = (id: string): LinearMemberIdentity => ({
    userId: id,
    organizationId: "org",
    active: true,
    guest: false,
    admin: false,
    teamIds: ["team"],
  });
  for (const id of [
    "owner",
    "inactive",
    "member",
    "new-member",
    "guest",
    "outside",
    "wrong-org",
    "wrong-user",
  ])
    identities.set(id, identity(id));
  identities.get("guest")!.guest = true;
  identities.get("outside")!.teamIds = [];
  identities.get("wrong-org")!.organizationId = "foreign";
  identities.get("wrong-user")!.userId = "another";
  let delayed: { entered(): void; wait: Promise<void> } | undefined;
  let lookupFails = false;
  const access = createWorkspaceAccess({
    store: db,
    publicUrl: "http://127.0.0.1",
    clientId: "client",
    installedOrganization: { id: "org", name: "Workspace" },
    now: () => now,
    memberships: {
      installation: async () => ({ id: "org", name: "Workspace" }),
      async member(_org, id) {
        if (lookupFails) throw new Error("Scripted membership outage");
        const value = structuredClone(identities.get(id)!);
        const barrier = delayed;
        if (barrier) {
          delayed = undefined;
          barrier.entered();
          await barrier.wait;
        }
        return value;
      },
    },
  });
  let serial = 0;
  async function task(actor: string | null, signal: string | null = null) {
    const id = `item-${++serial}`,
      sessionId = `session-${serial}`;
    const item = await insertQueuedItem(db, { id, sessionKey: sessionId, title: "Export rows" });
    await ensureLinearSession(db, { sessionId, issueId: id, now });
    await recordLinearInstallation(db, {
      sessionId,
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      teamId: "team",
      observedAtMs: now,
    });
    await beginImplementRun(db, item.id, now - 10);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const question = await openQuestionPg(db, {
      itemId: item.id,
      sessionId,
      body: "Include archived rows?",
      now,
    });
    const event = parseAgentEvent(
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "prompted",
        webhookTimestamp: now + 100,
        organizationId: "org",
        oauthClientId: "client",
        appUserId: "app",
        agentSession: { id: sessionId, issue: { id, team: { id: "team" } } },
        agentActivity: {
          id: `activity-${serial}`,
          userId: actor,
          signal,
          createdAt: new Date(now + 1).toISOString(),
          content: { type: "prompt", body: "Yes" },
        },
      }),
      `delivery-${serial}`,
      now + 100,
    )!;
    return { item, question, event };
  }
  const clock = new FakeClock(now);
  const loop = attachOrchestrator({
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: root,
    tracker: createFakeTracker(),
    clock,
    authorizeLinearEvent: decide(access.authorizeLinearEvent),
    recheckLinearEvent: access.recheckLinearEvent,
  });
  const resumes = async () =>
    (await listJobs(db)).filter((j) => j.queue === JOB_KIND.resume).length;
  const audits = async () =>
    (
      await db.run((q) =>
        q.all(
          q.orm
            .select()
            .from(q.t.workspaceAccessAudit)
            .where(eq(q.t.workspaceAccessAudit.action, "access.denied")),
        ),
      )
    ).length;
  try {
    for (const actor of ["inactive", "guest", "outside", "wrong-org", "wrong-user", null]) {
      const t = await task(actor),
        before = await audits();
      await loop.onLinearEvent(t.event);
      observe(
        `Linear actor ${actor ?? "missing"} cannot answer or resume`,
        (await getQuestion(db, t.question.id))?.status === "open" &&
          (await resumes()) === 0 &&
          (await audits()) === before + 1,
        {
          question: (await getQuestion(db, t.question.id))?.status,
          resumes: await resumes(),
          audits: (await audits()) - before,
        },
      );
    }
    const echo = await task("app"),
      beforeEcho = await audits();
    await loop.onLinearEvent(echo.event);
    observe(
      "a prompt echoed from Paws' own app user is ignored without an audit row",
      (await getQuestion(db, echo.question.id))?.status === "open" &&
        (await resumes()) === 0 &&
        (await listPendingLinearTurns(db, echo.event.sessionId!)).length === 0 &&
        (await audits()) === beforeEcho,
      {
        question: (await getQuestion(db, echo.question.id))?.status,
        resumes: await resumes(),
        audits: (await audits()) - beforeEcho,
      },
    );
    identities.get("owner")!.teamIds = [];
    const outsideOwner = await task("owner");
    await loop.onLinearEvent(outsideOwner.event);
    observe(
      "workspace ownership cannot bypass mapped Linear team membership",
      (await getQuestion(db, outsideOwner.question.id))?.status === "open" &&
        (await resumes()) === 0,
      { role: (await workspaceMember(db, "workspace", "owner"))?.role },
    );
    identities.get("owner")!.teamIds = ["team"];
    const positive = await task("new-member");
    await loop.onLinearEvent(positive.event);
    await loop.onLinearEvent(positive.event);
    observe(
      "verified in-team Linear actor answers once without a Paws browser identity",
      (await getQuestion(db, positive.question.id))?.answeredBy === "new-member" &&
        (await resumes()) === 1 &&
        (await workspaceMember(db, "workspace", "new-member")) === null,
      {
        answer: (await getQuestion(db, positive.question.id))?.answeredBy,
        resumes: await resumes(),
      },
    );
    const stop = await task("inactive", "stop"),
      beforeStop = await audits();
    await loop.onLinearEvent(stop.event);
    observe(
      "an inactive member's stop signal cannot cancel canonical work",
      (await getQuestion(db, stop.question.id))?.status === "open" &&
        (await audits()) === beforeStop + 1,
      { question: (await getQuestion(db, stop.question.id))?.status },
    );
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    delayed = { entered: entered.resolve, wait: release.promise };
    const changed = await task("member"),
      pending = loop.onLinearEvent(changed.event);
    await entered.promise;
    now++;
    await syncWorkspaceMember(db, {
      workspaceId: "workspace",
      userId: "member",
      active: false,
      role: "member",
      teamIds: ["team"],
      now,
    });
    release.resolve();
    await pending;
    observe(
      "membership demotion during verified actor lookup prevents answer",
      (await getQuestion(db, changed.question.id))?.status === "open" && (await resumes()) === 1,
      {
        question: (await getQuestion(db, changed.question.id))?.status,
        role: (await workspaceMember(db, "workspace", "member"))?.role,
      },
    );
    const unavailable = await task("new-member"),
      beforeUnavailable = await audits();
    lookupFails = true;
    let rejected = false;
    try {
      await loop.onLinearEvent(unavailable.event);
    } catch {
      rejected = true;
    }
    lookupFails = false;
    observe(
      "transient membership failure leaves the same answer retryable",
      rejected &&
        (await getQuestion(db, unavailable.question.id))?.status === "open" &&
        (await audits()) === beforeUnavailable,
      { rejected },
    );
    await loop.onLinearEvent(unavailable.event);
    observe(
      "repaired membership lookup accepts exact retry once",
      (await getQuestion(db, unavailable.question.id))?.status === "answered" &&
        (await resumes()) === 2,
      { resumes: await resumes() },
    );
    const removeOwnerTeam = async () => {
      now++;
      await syncWorkspaceMember(db, {
        workspaceId: "workspace",
        userId: "owner",
        active: true,
        role: "member",
        teamIds: [],
        now,
      });
    };
    const restoreOwnerTeam = async () =>
      await syncWorkspaceMember(db, {
        workspaceId: "workspace",
        userId: "owner",
        active: true,
        role: "member",
        teamIds: ["team"],
        now,
      });
    const queued = await task("owner");
    let calls = 0;
    const queueLoop = attachOrchestrator({
      store: db,
      jobs: new JobLoop(db, clock),
      outbox: new OutboxDispatcher(db, clock),
      pawsRoot: root,
      tracker: createFakeTracker(),
      clock,
      authorizeLinearEvent: async (event) => {
        calls++;
        const decision = await decide(access.authorizeLinearEvent)(event);
        await removeOwnerTeam();
        return decision;
      },
      recheckLinearEvent: access.recheckLinearEvent,
    });
    await queueLoop.onLinearEvent(queued.event);
    observe(
      "queued execution rechecks stored membership after one Linear authorization",
      calls === 1 &&
        (await getQuestion(db, queued.question.id))?.status === "open" &&
        (await resumes()) === 2 &&
        (await listPendingLinearTurns(db, queued.event.sessionId!)).length === 0,
      {
        calls,
        question: (await getQuestion(db, queued.question.id))?.status,
        resumes: await resumes(),
      },
    );
    await queueLoop.shutdown();
    await restoreOwnerTeam();
    const followup = await task("owner");
    await answerQuestionPg(db, followup.question.id, {
      answer: "Earlier answer",
      answeredBy: "owner",
      eventKey: "earlier-answer",
      now,
    });
    let followupCalls = 0;
    const followupLoop = attachOrchestrator({
      store: db,
      jobs: new JobLoop(db, clock),
      outbox: new OutboxDispatcher(db, clock),
      pawsRoot: root,
      tracker: createFakeTracker(),
      clock,
      authorizeLinearEvent: async (event) => {
        followupCalls++;
        const decision = await decide(access.authorizeLinearEvent)(event);
        await removeOwnerTeam();
        return decision;
      },
      recheckLinearEvent: access.recheckLinearEvent,
    });
    await followupLoop.onLinearEvent(followup.event);
    const turn = await db.run((q) =>
      q.one(
        q.orm
          .select({ state: q.t.linearTurn.state })
          .from(q.t.linearTurn)
          .where(eq(q.t.linearTurn.eventKey, followup.event.dedupeKey)),
      ),
    );
    observe(
      "a follow-up revoked before queued execution cannot survive as pending steering",
      followupCalls === 1 &&
        turn?.state === "cancelled" &&
        (await listPendingLinearTurns(db, followup.event.sessionId!)).length === 0,
      { calls: followupCalls, turn },
    );
    await followupLoop.shutdown();
  } finally {
    writeFileSync(
      join(root, "audit.json"),
      JSON.stringify(
        await db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit))),
        null,
        2,
      ),
    );
    await loop.shutdown();
    await access.stop();
    await close();
  }
}

export async function probeWorkspaceLinearHttps(root: string, observe: Observe) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const key = join(root, "local.key"),
    cert = join(root, "local.crt");
  const generated = Bun.spawnSync(
    [
      "/usr/bin/openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-config",
      "/dev/null",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { env: { PATH: "/usr/bin:/bin", HOME: root } },
  );
  if (generated.exitCode !== 0) throw new Error("Local TLS fixture generation failed");
  chmodSync(key, 0o600);
  const reservation = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null),
  });
  const port = reservation.port!;
  await reservation.stop(true);
  const nativeFetch = globalThis.fetch;
  let polled: unknown[] = [];
  const reads: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: unknown, init?: RequestInit) => {
      if (String(input) !== "https://api.linear.app/graphql")
        throw new Error("Unscripted request rejected");
      const { query, variables } = JSON.parse(String(init?.body)) as {
        query: string;
        variables: { id?: string };
      };
      reads.push(query.split(" {")[0]!);
      const connection = (nodes: unknown[]) => ({
        nodes,
        pageInfo: { hasNextPage: false, endCursor: null },
      });
      const metadata = { team: { id: "team" }, project: null, assignee: null, priority: 0 };
      if (query.includes("IssueSnapshot"))
        return Response.json({
          data: {
            issue: {
              id: variables.id,
              identifier: variables.id,
              title: "Export rows",
              description: null,
              ...metadata,
              children: connection([]),
            },
          },
        });
      if (query.includes("IssueRelations"))
        return Response.json({
          data: {
            issue: {
              id: variables.id,
              relations: connection([]),
              inverseRelations: connection([]),
            },
          },
        });
      if (query.includes("IssueOwnership"))
        return Response.json({
          data: {
            issue: {
              id: variables.id,
              ...metadata,
              state: { type: "started" },
              delegate: { id: "app" },
            },
          },
        });
      const viewer = { id: "app", app: true, organization: { id: "org", name: "Workspace" } };
      if (query.includes("PawsBrowserInstallation")) return Response.json({ data: { viewer } });
      if (query.includes("PawsBrowserMembership"))
        return Response.json({
          data: {
            viewer,
            user: {
              id: variables.id,
              active: true,
              guest: false,
              admin: false,
              organization: { id: "org" },
              teams: {
                nodes: variables.id === "outside" ? [] : [{ id: "team" }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      if (query.includes("PawsSessionInstallation"))
        return Response.json({
          data: {
            viewer,
            agentSession: {
              id: variables.id,
              appUser: viewer,
              issue: { id: variables.id, team: { id: "team" } },
            },
          },
        });
      if (query.includes("PawsTeamAccess"))
        return Response.json({ data: { team: { id: "team" } } });
      if (query.includes("IntakePoll")) {
        const activities = polled;
        polled = [];
        return Response.json({
          data: {
            viewer,
            issues: connection([]),
            comments: connection([]),
            agentSessions: connection([]),
            agentActivities: connection(activities),
          },
        });
      }
      if (query.includes("QuestionThread"))
        return Response.json({
          data: { agentSession: { id: variables.id, activities: connection([]) } },
        });
      if (query.includes("agentActivityCreate"))
        return Response.json({
          data: {
            agentActivityCreate: { success: true, agentActivity: { id: "fixture-progress" } },
          },
        });
      throw new Error("Unscripted Linear operation rejected");
    },
    { preconnect: () => undefined },
  );
  await migratedHome(root);
  const paws = await startPaws({
    PAWS_HOME: root,
    PAWS_HOST: "127.0.0.1",
    PAWS_PORT: String(port),
    PAWS_PUBLIC_DASHBOARD: "1",
    PAWS_PUBLIC_URL: `https://127.0.0.1:${port}`,
    PAWS_TLS_KEY_PATH: key,
    PAWS_TLS_CERT_PATH: cert,
    LINEAR_MODE: "agent-session",
    LINEAR_CLIENT_ID: "client",
    LINEAR_CLIENT_SECRET: "client-secret-marker",
    LINEAR_ACCESS_TOKEN: "fixture-access",
    LINEAR_APP_USER_ID: "app",
    LINEAR_TEAM_ID: "team",
    PAWS_WEBHOOKS: "true",
    LINEAR_WEBHOOK_SECRET: "fixture-signing",
  });
  const db = paws.store,
    now = Date.now();
  await putWorkspaceUser(db, {
    id: "owner",
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  await consumeWorkspaceBootstrap(db, {
    id: "workspace",
    organizationId: "org",
    name: "Workspace",
    userId: "owner",
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  await putWorkspaceUser(db, {
    id: "inactive",
    linearUserId: "inactive",
    name: "Inactive",
    email: "inactive@example.invalid",
  });
  await syncWorkspaceMember(db, {
    workspaceId: "workspace",
    userId: "inactive",
    active: false,
    role: "member",
    teamIds: [],
    now,
  });
  let sequence = 0;
  async function task(actor: string, signal: string | null = null) {
    const id = `native-${++sequence}`,
      at = Date.now();
    const item = await insertQueuedItem(db, { id, sessionKey: id, title: "Export rows" });
    await ensureLinearSession(db, { sessionId: id, issueId: id, now: at });
    await recordLinearInstallation(db, {
      sessionId: id,
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      teamId: "team",
      observedAtMs: at,
    });
    await beginImplementRun(db, id, at - 10);
    await applyWorkItemEvent(db, id, "blocking_question");
    const question = await openQuestionPg(db, {
      itemId: id,
      sessionId: id,
      body: "Include archived rows?",
      now: at - 1,
    });
    const activity = {
      id: `native-activity-${sequence}`,
      userId: actor,
      user: { id: actor },
      createdAt: new Date(at).toISOString(),
      updatedAt: new Date(at).toISOString(),
      signal,
      content: { type: "prompt", body: "Yes" },
      agentSession: { id, issue: { id } },
    };
    const payload = JSON.stringify({
      type: "AgentSessionEvent",
      action: "prompted",
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      webhookTimestamp: at,
      agentSession: { id, issue: { id, team: { id: "team" } } },
      agentActivity: activity,
    });
    return { item, question, activity, payload };
  }
  const send = (body: string, valid = true) =>
    new Promise<number>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/webhooks/linear",
          method: "POST",
          ca: readFileSync(cert),
          rejectUnauthorized: true,
          headers: {
            "linear-delivery": `delivery-${sequence}-${valid}`,
            "linear-signature": valid
              ? createHmac("sha256", "fixture-signing").update(body).digest("hex")
              : "0".repeat(64),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode!));
        },
      );
      req.setTimeout(5000, () => req.destroy(new Error("Local HTTPS timed out")));
      req.on("error", reject);
      req.end(body);
    });
  const until = async (check: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 3000;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error("Expected local event did not settle");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const denied = async () =>
    (
      await db.run((q) =>
        q.all(
          q.orm
            .select({ id: q.t.workspaceAccessAudit.id })
            .from(q.t.workspaceAccessAudit)
            .where(eq(q.t.workspaceAccessAudit.action, "access.denied")),
        ),
      )
    ).length;
  const startup = Date.now() + 3000;
  while (
    ((jobs) =>
      ["scheduler.tick", "linear.epics.reconcile"].some(
        (queue) => !jobs.some((job) => job.queue === queue && job.fireCount >= 1),
      ))(await listJobs(db))
  ) {
    if (Date.now() > startup) throw new Error("Startup reconcile did not settle");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  try {
    const invalid = await task("inactive");
    const invalidStatus = await send(invalid.payload, false);
    observe(
      "normal protected HTTPS rejects an unsigned human action",
      invalidStatus === 401 && (await getQuestion(db, invalid.question.id))?.status === "open",
      { status: invalidStatus },
    );
    for (const [actor, signal] of [
      ["inactive", null],
      ["outside", "stop"],
    ] as const) {
      const t = await task(actor, signal),
        before = await denied();
      const status = await send(t.payload);
      await until(async () => (await denied()) > before);
      observe(
        `normal signed HTTPS denies ${actor} ${signal ?? "answer"} semantically without retrying delivery`,
        status === 200 &&
          (await getQuestion(db, t.question.id))?.status === "open" &&
          (await listJobs(db)).filter((j) => j.queue === JOB_KIND.resume).length === 0,
        {
          status,
          question: (await getQuestion(db, t.question.id))?.status,
          denialAudits: (await denied()) - before,
        },
      );
    }
    const stopped = await task("inactive", "stop"),
      before = await denied();
    polled = [stopped.activity];
    await paws.catchUp();
    observe(
      "normal catch-up denial cannot reach the poller stop fallback",
      (await denied()) === before + 1 &&
        (await getQuestion(db, stopped.question.id))?.status === "open" &&
        (await listJobs(db)).filter((j) => j.queue === JOB_KIND.command).length === 0,
      {
        question: (await getQuestion(db, stopped.question.id))?.status,
        denials: (await denied()) - before,
        commands: (await listJobs(db)).filter((j) => j.queue === JOB_KIND.command).length,
      },
    );
    const allowed = await task("new-member");
    polled = [allowed.activity];
    await paws.catchUp();
    await until(async () => (await getQuestion(db, allowed.question.id))?.status === "answered");
    polled = [allowed.activity];
    await paws.catchUp();
    observe(
      "normal catch-up permits a verified teammate without a browser identity exactly once",
      (await getQuestion(db, allowed.question.id))?.answeredBy === "new-member" &&
        (await listJobs(db)).filter((j) => j.jobKey === `resume:answer:${allowed.question.id}`)
          .length === 1 &&
        (await workspaceMember(db, "workspace", "new-member")) === null,
      {
        answeredBy: (await getQuestion(db, allowed.question.id))?.answeredBy,
        resumes: (await listJobs(db)).filter(
          (j) => j.jobKey === `resume:answer:${allowed.question.id}`,
        ).length,
      },
    );
    await until(async () => (await getWorkItem(db, allowed.item.id))?.state === "failed");
    const permittedStop = await task("new-member", "stop");
    // Why: A real item has its Linear snapshot, so the scheduler's sweep does not reconcile it mid-stop.
    await db.run((q) =>
      saveDependencySnapshotSteps(q, {
        itemId: permittedStop.item.id,
        workspaceId: "workspace",
        generation: 1,
        scope: "[]",
        blockerStates: "{}",
        blockerKeys: "{}",
      }),
    );
    polled = [permittedStop.activity];
    await paws.catchUp();
    observe(
      "normal catch-up retains canonical Stop for an authorized teammate",
      (await getQuestion(db, permittedStop.question.id))?.status === "open" &&
        (await getWorkItem(db, permittedStop.item.id))?.state === "paused",
      {
        question: (await getQuestion(db, permittedStop.question.id))?.status,
        state: (await getWorkItem(db, permittedStop.item.id))?.state,
      },
    );
  } finally {
    await paws.stop();
    globalThis.fetch = nativeFetch;
    writeFileSync(join(root, "requests.json"), JSON.stringify(reads, null, 2));
  }
}

function decide(authorize: (event: AcceptedLinearEvent) => Promise<boolean>) {
  return async (event: AcceptedLinearEvent): Promise<IntakeDecision> =>
    (await authorize(event)) ? { outcome: "accepted" } : { outcome: "refused", reason: "denied" };
}
