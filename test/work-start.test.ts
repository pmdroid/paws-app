import { afterEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
  claimNextJob,
  getTaskModeSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  itemOwnerUserIdSteps,
  JobLoop,
  listJobs,
  listWorkItemEventRowsSteps,
  workScheduleSteps,
  workStartSteps,
  type Db,
} from "../src/db";
import { FakeClock } from "../src/core";
import { type WorkspacePrincipal } from "../src/workspace";
import {
  approveWork,
  createWorkSchedule,
  handleWorkRequest,
  reviseWork,
  runWorkScheduleOccurrence,
  saveAndStartWork,
  saveWork,
  startWork,
  updateWorkSchedule,
  WORK_PROPOSALS_PATH,
  WORK_SCHEDULE_QUEUE,
  workScheduleJobHandler,
  type SaveWorkInput,
  type StartActor,
} from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

const ADA: StartActor = { workspaceId: "workspace", userId: "ada" };
const BO: StartActor = { workspaceId: "workspace", userId: "bo" };

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  openStores.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values([
        { id: "ada", linearUserId: "linear-ada", name: "Ada", email: "ada@example.test" },
        { id: "bo", linearUserId: "linear-bo", name: "Bo", email: "bo@example.test" },
        { id: "cy", linearUserId: "linear-cy", name: "Cy", email: "cy@example.test" },
      ]),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values([
          member("ada", "admin"),
          member("bo", "member"),
          { ...member("cy", "member"), revokedAt: 5 },
        ]),
    (q) =>
      q.orm
        .insert(q.t.repositoryCatalog)
        .values([catalog("acme", "widgets"), catalog("acme", "gadgets")]),
  );
  return db;
}

function member(userId: string, role: string) {
  return {
    workspaceId: "workspace",
    userId,
    role,
    source: "linear",
    active: 1,
    checkedAt: 1,
  };
}

function catalog(owner: string, repo: string) {
  return {
    repository: `${owner}/${repo}`,
    owner,
    repo,
    remoteUrl: `https://github.com/${owner}/${repo}.git`,
    defaultBranch: "main",
    refreshedAt: 1,
  };
}

function request(overrides: Partial<SaveWorkInput> = {}): SaveWorkInput {
  return {
    actor: ADA,
    title: "Sort widgets by colour",
    brief: "Add a colour sort to the widget list.",
    acceptanceCriteria: "Grey sorts last.",
    repository: "acme/widgets",
    mode: "code",
    idempotencyKey: "form-token-1",
    now: 1_000,
    ...overrides,
  };
}

test("save stores a proposed item with its key and brief, and no session or queued run", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  expect(saved.created).toBe(true);
  const { item, start } = saved;
  expect(item.state).toBe("proposed");
  expect(item.key).toMatch(/^PAWS-\d+$/);
  expect(item.pawsKey).toBe(item.key);
  expect(item.issue).toBeNull();
  expect(item.linearIssueId).toBeNull();
  expect(await db.run((q) => itemOwnerUserIdSteps(q, item.id))).toBeNull();
  expect(item.sessionId).toBe(item.id);
  expect(item.branchName).toBe(`paws/${item.key.toLowerCase()}`);
  expect(item.brief?.issue).toEqual({
    source: null,
    issueId: item.id,
    identifier: item.id,
    title: "Sort widgets by colour",
    description: "Add a colour sort to the widget list.",
    acceptanceCriteria: "Grey sorts last.",
  });
  expect(start).toMatchObject({
    proposedBy: "ada",
    repository: "acme/widgets",
    mode: "code",
    startedAt: null,
  });
  expect(await db.run((q) => getTaskModeSteps(q, item.id))).toBeNull();
  expect(await db.run((q) => getWorkItemRepositorySteps(q, item.id))).toBeNull();
  const jobs = await db.run((q) => q.all(q.orm.select().from(q.t.job)));
  expect(jobs).toEqual([]);
});

test("two calls with the same key create one work item", async () => {
  const db = await openStore();
  const [first, second] = await Promise.all([saveWork(db, request()), saveWork(db, request())]);
  if (!first.ok || !second.ok) throw new Error("save refused");
  expect(second.item.id).toBe(first.item.id);
  expect([first.created, second.created].sort()).toEqual([false, true]);
  const again = await saveAndStartWork(db, request({ title: "Something else" }));
  if (!again.ok) throw new Error(again.refusal.message);
  expect(again.item.id).toBe(first.item.id);
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(1);
  const other = await saveWork(db, request({ actor: { ...ADA, workspaceId: "elsewhere" } }));
  expect(other.ok).toBe(false);
});

test("createOnly refuses an existing key before starting that other item", async () => {
  const db = await openStore();
  const first = await saveWork(db, request());
  if (!first.ok) throw new Error(first.refusal.message);
  const refused = await saveAndStartWork(
    db,
    request({ createOnly: true, title: "Unrelated follow-up" }),
  );
  expect(!refused.ok && refused.refusal.reason).toBe("changed");
  const item = (await db.run((q) => getWorkItemSteps(q, first.item.id)))!;
  expect(item.state).toBe("proposed");
  expect(item.title).toBe("Sort widgets by colour");
  expect((await db.run((q) => workStartSteps(q, first.item.id)))?.startedAt).toBeNull();
});

test("a saved item started twice at the same moment gets one session and one queued run", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const [first, second] = await Promise.all([
    startWork(db, { actor: ADA, itemId: saved.item.id, now: 2_000 }),
    startWork(db, { actor: ADA, itemId: saved.item.id, now: 2_000 }),
  ]);
  if (!first.ok || !second.ok) throw new Error("start refused");
  expect([first.started, second.started].sort()).toEqual([false, true]);
  const item = (await db.run((q) => getWorkItemSteps(q, saved.item.id)))!;
  expect(item.state).toBe("queued");
  expect(item.sessionId).not.toBe(item.id);
  expect(item.sessionId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(first.item.sessionId).toBe(item.sessionId);
  expect(second.item.sessionId).toBe(item.sessionId);
  const events = await db.run((q) => listWorkItemEventRowsSteps(q, item.id));
  expect(events.filter((event) => event.event === "work_started")).toHaveLength(1);
  expect(await db.run((q) => getTaskModeSteps(q, item.id))).toBe("code");
  expect(await db.run((q) => getWorkItemRepositorySteps(q, item.id))).toEqual({
    owner: "acme",
    repo: "widgets",
    remoteUrl: "https://github.com/acme/widgets.git",
  });
});

test("work that one member saves and another starts is owned by the member who started it", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request({ actor: BO }));
  if (!saved.ok) throw new Error(saved.refusal.message);
  expect(await db.run((q) => itemOwnerUserIdSteps(q, saved.item.id))).toBeNull();
  const started = await startWork(db, { actor: ADA, itemId: saved.item.id });
  if (!started.ok) throw new Error(started.refusal.message);
  expect(await db.run((q) => itemOwnerUserIdSteps(q, saved.item.id))).toBe("ada");
  expect(started.start.proposedBy).toBe("bo");
  expect(started.start.startedBy).toBe("ada");
});

test("a start whose approval was given before the repository changed runs nothing", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request({ needsApproval: true }));
  if (!saved.ok) throw new Error(saved.refusal.message);
  const unapproved = await startWork(db, { actor: ADA, itemId: saved.item.id });
  expect(!unapproved.ok && unapproved.refusal.reason).toBe("approval");

  const approved = await approveWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    version: saved.start.version,
  });
  expect(approved.ok).toBe(true);
  const revised = await reviseWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    repository: "acme/gadgets",
  });
  if (!revised.ok) throw new Error(revised.refusal.message);
  expect(revised.start.version).toBe(saved.start.version + 1);

  const stale = await startWork(db, { actor: ADA, itemId: saved.item.id });
  expect(!stale.ok && stale.refusal.reason).toBe("changed");
  const item = (await db.run((q) => getWorkItemSteps(q, saved.item.id)))!;
  expect(item.state).toBe("proposed");
  expect(await db.run((q) => getWorkItemRepositorySteps(q, item.id))).toBeNull();

  await approveWork(db, { actor: ADA, itemId: item.id, version: revised.start.version });
  const started = await startWork(db, { actor: ADA, itemId: item.id });
  if (!started.ok) throw new Error(started.refusal.message);
  expect(started.started).toBe(true);
  expect((await db.run((q) => getWorkItemRepositorySteps(q, item.id)))?.repo).toBe("gadgets");
});

test("a start of a request that changed after the caller read it runs nothing", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  await reviseWork(db, { actor: ADA, itemId: saved.item.id, title: "Sort by hue" });
  const stale = await startWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    expectedVersion: saved.start.version,
  });
  expect(!stale.ok && stale.refusal.reason).toBe("changed");
});

test("a member starts work on any connected repository, and one that is not connected is refused", async () => {
  const db = await openStore();
  for (const repository of ["acme/widgets", "ACME/Gadgets"]) {
    const started = await saveAndStartWork(
      db,
      request({ actor: BO, repository, idempotencyKey: repository }),
    );
    if (!started.ok) throw new Error(started.refusal.message);
    expect(started.item.state).toBe("queued");
  }
  const refused = await saveAndStartWork(
    db,
    request({ actor: BO, repository: "acme/secret", idempotencyKey: "secret" }),
  );
  expect(!refused.ok && refused.refusal.reason).toBe("repository");
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(2);
});

test("the command refuses people who may not act", async () => {
  const db = await openStore();
  const revoked = await saveWork(
    db,
    request({ actor: { workspaceId: "workspace", userId: "cy" } }),
  );
  expect(!revoked.ok && revoked.refusal.reason).toBe("actor");
  const stranger = await saveWork(
    db,
    request({ actor: { workspaceId: "workspace", userId: "nobody" } }),
  );
  expect(!stranger.ok && stranger.refusal.reason).toBe("actor");
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const start = await startWork(db, {
    actor: { workspaceId: "workspace", userId: "cy" },
    itemId: saved.item.id,
  });
  expect(!start.ok && start.refusal.reason).toBe("actor");
});

test("an item with a source keeps the source's key and issue reference", async () => {
  const db = await openStore();
  const started = await saveAndStartWork(
    db,
    request({
      source: {
        provider: "fixture",
        externalId: "fixture-1",
        key: "FX-1",
        url: "https://issues.example.test/FX-1",
      },
    }),
  );
  if (!started.ok) throw new Error(started.refusal.message);
  expect(started.item.key).toBe("FX-1");
  expect(started.item.branchName).toBe("paws/fx-1");
  expect(started.item.issue?.url).toBe("https://issues.example.test/FX-1");
  expect(started.item.brief?.issue.source).toBe("fixture");
});

test("save then revise and start once", async () => {
  const db = await openStore();
  const bo = { ...BO, role: "member", authenticatedAt: 1, teamIds: [] } as WorkspacePrincipal;
  const ada = { ...ADA, role: "admin", authenticatedAt: 1, teamIds: [] } as WorkspacePrincipal;
  const post = (principal: WorkspacePrincipal, body: unknown) =>
    handleWorkRequest(
      new Request(`http://paws.test${WORK_PROPOSALS_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { store: db, principal },
    );
  const draft = {
    clientToken: "form-token-1",
    title: "Sort widgets",
    brief: "Add a colour sort.",
    acceptanceCriteria: "Grey sorts last.",
    repository: "acme/widgets",
    mode: "code",
  };
  const saved = await post(bo, draft);
  expect(saved!.status).toBe(201);
  const created = (await saved!.json()) as { itemId: string; key: string; version: number };
  expect(created.key).toMatch(/^PAWS-\d+$/);
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.job)))).toEqual([]);
  expect((await db.run((q) => getWorkItemSteps(q, created.itemId)))?.state).toBe("proposed");
  expect(await db.run((q) => itemOwnerUserIdSteps(q, created.itemId))).toBeNull();
  expect((await post(bo, { ...draft, title: "Other" }))!.status).toBe(200);
  const revised = await post(bo, {
    itemId: created.itemId,
    version: 0,
    action: "revise",
    fields: { ...draft, title: "Sort widgets by hue", repository: "acme/gadgets", mode: "plan" },
  });
  expect(revised!.status).toBe(200);
  expect(await revised!.json()).toMatchObject({
    itemId: created.itemId,
    key: created.key,
    version: 1,
  });
  const stale = {
    itemId: created.itemId,
    version: 0,
    action: "revise",
    fields: { title: "Stale" },
  };
  expect((await post(bo, stale))!.status).toBe(409);
  expect((await db.run((q) => getWorkItemSteps(q, created.itemId)))?.title).toBe(
    "Sort widgets by hue",
  );
  const start = { itemId: created.itemId, version: 1, action: "start" };
  expect((await post(ada, start))!.status).toBe(201);
  expect((await post(ada, start))!.status).toBe(200);
  const item = (await db.run((q) => getWorkItemSteps(q, created.itemId)))!;
  expect(item.state).toBe("queued");
  expect(await db.run((q) => itemOwnerUserIdSteps(q, created.itemId))).toBe("ada");
  const row = (await db.run((q) => q.all(q.orm.select().from(q.t.workStart))))[0]!;
  expect(row).toMatchObject({ proposedBy: "bo", startedBy: "ada" });
  const events = await db.run((q) => listWorkItemEventRowsSteps(q, created.itemId));
  expect(events.filter((event) => event.event === "work_started")).toHaveLength(1);
});

test("one proposal per local occurrence", async () => {
  const db = await openStore();
  const clock = new FakeClock(Date.UTC(2026, 9, 31, 12, 0, 0));
  const saved = await saveWork(db, request({ actor: ADA, now: clock.now() }));
  if (!saved.ok) throw new Error(saved.refusal.message);
  const created = await createWorkSchedule(db, {
    actor: ADA,
    itemId: saved.item.id,
    version: saved.start.version,
    frequency: "daily",
    localTime: "01:30",
    timeZone: "America/New_York",
    now: clock.now(),
  });
  if (!created.ok) throw new Error(created.refusal.message);
  const { schedule } = created;
  // The first 01:30 on the fall-back day is EDT (05:30 UTC), not the repeated EST one.
  expect(schedule.nextDueAt).toBe(Date.UTC(2026, 10, 1, 5, 30, 0));

  clock.advance(schedule.nextDueAt! - clock.now());
  const crashed = await claimNextJob(db, {
    now: clock.now(),
    queues: [WORK_SCHEDULE_QUEUE],
    leaseMs: 60_000,
    workerId: "first",
  });
  expect(crashed?.queue).toBe(WORK_SCHEDULE_QUEUE);

  // Restart at the repeated local 01:30, after the crashed worker's lease expired.
  clock.advance(Date.UTC(2026, 10, 1, 6, 30, 0) - clock.now());
  const worker = new JobLoop(db, clock, { workerId: "second" });
  worker.register(
    WORK_SCHEDULE_QUEUE,
    workScheduleJobHandler(db, () => clock.now()),
  );
  const ran = await worker.tick([WORK_SCHEDULE_QUEUE]);
  expect(ran?.id).toBe(crashed?.id);
  // A retry at the same repeated local time still finds the one saved occurrence.
  const retried = await runWorkScheduleOccurrence(db, {
    scheduleId: schedule.id,
    now: clock.now(),
  });
  expect(retried.status).toBe("existing");

  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(2);
  const proposal = items.find((item) => item.id !== saved.item.id)!;
  expect(proposal.state).toBe("proposed");
  expect(proposal.sessionId).toBe(proposal.id);
  expect(await db.run((q) => itemOwnerUserIdSteps(q, proposal.id))).toBeNull();
  const starts = await db.run((q) => q.all(q.orm.select().from(q.t.workStart)));
  expect(starts.find((start) => start.itemId === proposal.id)).toMatchObject({
    idempotencyKey: `schedule:${schedule.id}:2026-11-01`,
    needsApproval: 0,
    approvedBy: null,
    approvedVersion: null,
    startedAt: null,
  });
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.run)))).toEqual([]);
  expect((await db.run((q) => workScheduleSteps(q, schedule.id)))?.nextDueAt).toBe(
    Date.UTC(2026, 10, 2, 6, 30, 0),
  );
  const scheduleJobs = (await listJobs(db)).filter((job) => job.queue === WORK_SCHEDULE_QUEUE);
  expect(
    scheduleJobs.filter(
      (job) => String((job.payload as { localDate?: string }).localDate) === "2026-11-01",
    ),
  ).toHaveLength(1);

  const started = await startWork(db, { actor: ADA, itemId: proposal.id, now: clock.now() });
  if (!started.ok) throw new Error(started.refusal.message);
  expect(started.started).toBe(true);
  expect(started.item.state).toBe("queued");
  expect(started.item.sessionId).not.toBe(proposal.id);
  expect(await db.run((q) => itemOwnerUserIdSteps(q, proposal.id))).toBe("ada");
});

test("a disabled member, paused schedule and ended schedule save nothing", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const created = await createWorkSchedule(db, {
    actor: BO,
    itemId: saved.item.id,
    version: saved.start.version,
    frequency: "daily",
    localTime: "09:00",
    timeZone: "America/New_York",
    now: Date.UTC(2026, 11, 22, 12, 0, 0),
  });
  if (!created.ok) throw new Error(created.refusal.message);
  const { schedule } = created;
  const due = schedule.nextDueAt!;
  expect(due).toBe(Date.UTC(2026, 11, 22, 14, 0, 0));

  const paused = await updateWorkSchedule(db, {
    actor: BO,
    id: schedule.id,
    action: "pause",
    now: due - 1_000,
  });
  expect(paused.ok && paused.schedule.nextDueAt).toBeNull();
  expect((await runWorkScheduleOccurrence(db, { scheduleId: schedule.id, now: due })).status).toBe(
    "skipped",
  );
  const resumed = await updateWorkSchedule(db, {
    actor: BO,
    id: schedule.id,
    action: "resume",
    now: due,
  });
  expect(resumed.ok).toBe(true);
  if (!resumed.ok) throw new Error(resumed.refusal.message);
  const nextDue = resumed.schedule.nextDueAt!;
  expect(nextDue).toBe(Date.UTC(2026, 11, 23, 14, 0, 0));

  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workspaceMember)
        .set({ active: 0 })
        .where(
          and(
            eq(q.t.workspaceMember.workspaceId, "workspace"),
            eq(q.t.workspaceMember.userId, "bo"),
          ),
        ),
    ),
  );
  const refused = await runWorkScheduleOccurrence(db, { scheduleId: schedule.id, now: nextDue });
  expect(refused.status).toBe("refused");
  expect(refused.refusal?.reason).toBe("actor");
  const disabledSchedule = await db.run((q) => workScheduleSteps(q, schedule.id));
  expect(disabledSchedule?.failureReason).toBe("Your Paws workspace membership is not active.");
  expect(
    (await db.run((q) => q.all(q.orm.select().from(q.t.workItem)))).filter(
      (item) => item.id !== saved.item.id,
    ),
  ).toEqual([]);

  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workspaceMember)
        .set({ active: 1 })
        .where(
          and(
            eq(q.t.workspaceMember.workspaceId, "workspace"),
            eq(q.t.workspaceMember.userId, "bo"),
          ),
        ),
    ),
  );
  const ended = await updateWorkSchedule(db, {
    actor: BO,
    id: schedule.id,
    action: "end",
  });
  expect(ended.ok && ended.schedule.state).toBe("ended");
  const before = (await listJobs(db)).length;
  const afterEnd = await runWorkScheduleOccurrence(db, {
    scheduleId: schedule.id,
    now: nextDue + 86_400_000,
  });
  expect(afterEnd.status).toBe("skipped");
  expect((await listJobs(db)).length).toBe(before);
});

test("a missing local time is skipped and missed dates save only the current one", async () => {
  const db = await openStore();
  const spring = await saveWork(db, request({ now: Date.UTC(2026, 2, 7, 12, 0, 0) }));
  if (!spring.ok) throw new Error(spring.refusal.message);
  const springSchedule = await createWorkSchedule(db, {
    actor: ADA,
    itemId: spring.item.id,
    version: spring.start.version,
    frequency: "daily",
    localTime: "02:30",
    timeZone: "America/New_York",
    now: Date.UTC(2026, 2, 7, 12, 0, 0),
  });
  if (!springSchedule.ok) throw new Error(springSchedule.refusal.message);
  expect(springSchedule.schedule.nextDueAt).toBe(Date.UTC(2026, 2, 9, 6, 30, 0));

  const missed = await saveWork(
    db,
    request({ now: Date.UTC(2026, 11, 20, 12, 0, 0), idempotencyKey: "missed-days" }),
  );
  if (!missed.ok) throw new Error(missed.refusal.message);
  const missedSchedule = await createWorkSchedule(db, {
    actor: ADA,
    itemId: missed.item.id,
    version: missed.start.version,
    frequency: "daily",
    localTime: "09:00",
    timeZone: "America/New_York",
    now: Date.UTC(2026, 11, 20, 12, 0, 0),
  });
  if (!missedSchedule.ok) throw new Error(missedSchedule.refusal.message);
  const ran = await runWorkScheduleOccurrence(db, {
    scheduleId: missedSchedule.schedule.id,
    now: Date.UTC(2026, 11, 22, 15, 0, 0),
  });
  expect(ran.status).toBe("created");
  const starts = await db.run((q) => q.all(q.orm.select().from(q.t.workStart)));
  expect(
    starts
      .map((start) => start.idempotencyKey)
      .filter((key) => key.startsWith(`schedule:${missedSchedule.schedule.id}:`)),
  ).toEqual([`schedule:${missedSchedule.schedule.id}:2026-12-22`]);
  expect((await db.run((q) => workScheduleSteps(q, missedSchedule.schedule.id)))?.nextDueAt).toBe(
    Date.UTC(2026, 11, 23, 14, 0, 0),
  );
});

test("an occurrence refused for a disconnected repository saves nothing and shows why", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const created = await createWorkSchedule(db, {
    actor: ADA,
    itemId: saved.item.id,
    version: saved.start.version,
    frequency: "daily",
    localTime: "09:00",
    timeZone: "America/New_York",
    now: Date.UTC(2026, 11, 22, 12, 0, 0),
  });
  if (!created.ok) throw new Error(created.refusal.message);
  await db.run((q) =>
    q.exec(
      q.orm
        .delete(q.t.repositoryCatalog)
        .where(eq(q.t.repositoryCatalog.repository, "acme/widgets")),
    ),
  );
  const due = created.schedule.nextDueAt!;
  const ran = await runWorkScheduleOccurrence(db, {
    scheduleId: created.schedule.id,
    now: due,
  });
  expect(ran.status).toBe("refused");
  expect(ran.refusal?.reason).toBe("repository");
  const after = await db.run((q) => workScheduleSteps(q, created.schedule.id));
  expect(after?.failureReason).toBe(
    "acme/widgets is not a repository this workspace has connected.",
  );
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.workItem)))).toHaveLength(1);
});

test("a cancelled proposal does not start", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const { applyWorkItemEventSteps } = await import("../src/db");
  await db.transaction((q) => applyWorkItemEventSteps(q, saved.item.id, "cancel"));
  const start = await startWork(db, { actor: ADA, itemId: saved.item.id });
  expect(!start.ok && start.refusal.reason).toBe("not_proposed");
});
