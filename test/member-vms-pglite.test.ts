import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  beginMemberVmDeleteSteps,
  cancelMemberVmJobsSteps,
  enqueueJobSteps,
  failMemberVmStepSteps,
  insertMemberVmSteps,
  memberVmByIdSteps,
  memberVmProviderIdSteps,
  openMemberVmJobSteps,
  retryMemberVmDeleteSteps,
  workspaceMemberVmsSteps,
  workspaceUserContactSteps,
  type Db,
  type MemberVm,
} from "../src/db";
import { MEMBER_VM_DELETE_QUEUE, startMemberVmDelete } from "../src/member-vm";
import { describePglite, seed, withoutForeignKeys, type PgliteTestDb } from "./pglite-fixtures";

const opened: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close();
});

async function connected(connect: () => Promise<PgliteTestDb>): Promise<Db> {
  const handle = await connect();
  opened.push(handle);
  await withoutForeignKeys(handle.db);
  return handle.db;
}

function insertVm(db: Db, id: string, userId = "owner", now = 10) {
  return db.run((q) =>
    insertMemberVmSteps(q, {
      id,
      workspaceId: "acme",
      userId,
      vmName: `${id}-paws`,
      pool: null,
      now,
    }),
  );
}

function setVm(db: Db, id: string, fields: Record<string, unknown>) {
  return seed(db, (q) => q.orm.update(q.t.memberVm).set(fields).where(eq(q.t.memberVm.id, id)));
}

async function vm(db: Db, id: string): Promise<MemberVm> {
  const row = await db.run((q) => memberVmByIdSteps(q, id));
  if (row === null) throw new Error(`no member VM ${id}`);
  return row;
}

describePglite((connect) => {
  test("a new VM reads back by id and by workspace", async () => {
    const db = await connected(connect);
    await insertVm(db, "later", "second", 20);
    await insertVm(db, "first");

    expect(await vm(db, "first")).toMatchObject({
      workspaceId: "acme",
      userId: "owner",
      vmName: "first-paws",
      step: "create",
      stepStartedAt: 10,
      deleteAt: null,
      deleteBlocked: null,
      deleteForce: 0,
      enrollmentsTracked: 1,
      updatedAt: 10,
    });
    expect(await db.run((q) => memberVmByIdSteps(q, "missing"))).toBeNull();
    const listed = await db.run((q) => workspaceMemberVmsSteps(q, "acme"));
    expect(listed.map((row) => row.id)).toEqual(["first", "later"]);
    expect(await db.run((q) => memberVmProviderIdSteps(q, "later-paws"))).toBeNull();
    await setVm(db, "later", { providerVmId: "m_later" });
    expect(await db.run((q) => memberVmProviderIdSteps(q, "later-paws"))).toBe("m_later");
    expect(await db.run((q) => memberVmProviderIdSteps(q, "free-paws"))).toBeNull();
  });

  test("a failure is stored only on the step it was read on, and never on a VM being deleted", async () => {
    const db = await connected(connect);
    await insertVm(db, "vm");
    const fail = (step: string, now: number) =>
      db.run((q) => failMemberVmStepSteps(q, { id: "vm", step, failure: "broke", now }));
    await fail("install", 60);
    expect((await vm(db, "vm")).failure).toBeNull();
    await fail("create", 61);
    expect(await vm(db, "vm")).toMatchObject({ failure: "broke", updatedAt: 61 });
    await setVm(db, "vm", { failure: null, deleteStep: "drain" });
    await fail("create", 62);
    expect((await vm(db, "vm")).failure).toBeNull();
  });

  test("a delete starts once and a retry only raises the force flag", async () => {
    const db = await connected(connect);
    await insertVm(db, "vm");
    await setVm(db, "vm", { runnerId: "box", deleteFailure: "old" });
    await db.run((q) =>
      beginMemberVmDeleteSteps(q, { id: "vm", requestedBy: "admin", force: 0, now: 100 }),
    );
    const begun = await vm(db, "vm");
    expect(begun).toMatchObject({
      deleteStep: "drain",
      deleteRunnerId: "box",
      deleteRequestedBy: "admin",
      deleteForce: 0,
      deleteStepStartedAt: 100,
      deleteFailure: null,
      updatedAt: 100,
    });
    expect(JSON.parse(begun.deleteAt!)).toEqual({ drain: 100 });

    await setVm(db, "vm", { deleteFailure: "busy" });
    await db.run((q) => retryMemberVmDeleteSteps(q, "vm", 1, 120));
    expect(await vm(db, "vm")).toMatchObject({
      deleteFailure: null,
      deleteBlocked: null,
      deleteForce: 1,
      deleteStepStartedAt: 120,
      updatedAt: 120,
    });
    await db.run((q) => retryMemberVmDeleteSteps(q, "vm", 0, 121));
    expect((await vm(db, "vm")).deleteForce).toBe(1);
  });

  test("a member VM's jobs are found by payload and cancelled by status", async () => {
    const db = await connected(connect);
    const enqueue = (queue: string, memberVmId: string) =>
      db.run((q) => enqueueJobSteps(q, { queue, payload: { memberVmId }, now: 1 }));
    const pending = await enqueue("provision", "vm");
    const running = await enqueue("provision", "busy");
    const other = await enqueue("provision", "other");
    await seed(db, (q) =>
      q.orm
        .update(q.t.job)
        .set({ status: "running", lockedBy: "worker", lockedUntil: 100 })
        .where(eq(q.t.job.id, running)),
    );
    const open = (queue: string, id: string) => db.run((q) => openMemberVmJobSteps(q, queue, id));

    expect(await open("provision", "vm")).toBe(true);
    expect(await open("provision", "busy")).toBe(true);
    expect(await open("provision", "none")).toBe(false);
    expect(await open("delete", "vm")).toBe(false);

    await db.run((q) =>
      cancelMemberVmJobsSteps(q, {
        queue: "provision",
        memberVmId: "busy",
        statuses: ["pending"],
        now: 200,
      }),
    );
    await db.run((q) =>
      cancelMemberVmJobsSteps(q, {
        queue: "provision",
        memberVmId: "vm",
        statuses: ["pending", "running"],
        now: 200,
      }),
    );
    const jobs = await db.run(function* (q) {
      const { job } = q.t;
      return yield* q.all(
        q.orm
          .select({
            id: job.id,
            status: job.status,
            finishedAt: job.finishedAt,
            lockedBy: job.lockedBy,
            lastError: job.lastError,
          })
          .from(job)
          .orderBy(job.id),
      );
    });
    expect(jobs).toEqual([
      {
        id: pending,
        status: "cancelled",
        finishedAt: 200,
        lockedBy: null,
        lastError: "member VM deleted",
      },
      { id: running, status: "running", finishedAt: null, lockedBy: "worker", lastError: null },
      { id: other, status: "pending", finishedAt: null, lockedBy: null, lastError: null },
    ]);
  });

  test("a user's contact details", async () => {
    const db = await connected(connect);
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "u1", linearUserId: "l1", name: "Ada", email: "ada@example.com" }),
    );
    expect(await db.run((q) => workspaceUserContactSteps(q, "u1"))).toEqual({
      name: "Ada",
      email: "ada@example.com",
    });
    expect(await db.run((q) => workspaceUserContactSteps(q, "u2"))).toBeNull();
  });
});

describePglite((connect) => {
  test("a delete request queues its job", async () => {
    const db = await connected(connect);
    await seed(
      db,
      (q) =>
        q.orm
          .insert(q.t.workspaceUser)
          .values({ id: "owner", linearUserId: "lin-owner", name: "Ada", email: "ada@x" }),
      (q) =>
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "acme",
          userId: "owner",
          role: "member",
          source: "linear",
          active: 1,
          checkedAt: 1,
        }),
    );
    const member = { workspaceId: "acme", userId: "owner" };

    await insertVm(db, "vm");
    const deleting = await startMemberVmDelete(db, { ...member, id: "vm", now: 12 });
    expect(deleting.deleteStep).toBe("drain");
    expect(await db.run((q) => openMemberVmJobSteps(q, MEMBER_VM_DELETE_QUEUE, "vm"))).toBe(true);
  });
});
