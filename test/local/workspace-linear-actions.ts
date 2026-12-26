import { eq } from "drizzle-orm";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock, JOB_KIND } from "../../src/core";
import {
  putWorkspaceUser,
  consumeWorkspaceBootstrap,
  syncWorkspaceMember,
  workspaceMember,
  insertQueuedItem,
  beginImplementRun,
  applyWorkItemEvent,
  JobLoop,
  OutboxDispatcher,
  listJobs,
  ensureLinearSession,
  recordLinearInstallation,
  listPendingLinearTurns,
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

function decide(authorize: (event: AcceptedLinearEvent) => Promise<boolean>) {
  return async (event: AcceptedLinearEvent): Promise<IntakeDecision> =>
    (await authorize(event)) ? { outcome: "accepted" } : { outcome: "refused", reason: "denied" };
}
