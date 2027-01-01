import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../core";
import {
  beginImplementRun,
  claimNextJob,
  enqueueJob,
  dueWaitsSteps,
  getJob,
  getPushOutage,
  getWorkItem,
  insertQueuedItem,
  listOpenQuestions,
  mergeWaitsSteps,
  type Db,
  type pgSchema,
} from "../db";
import { CodeHostError } from "../plugins";
import { findOpenQuestion, getQuestion } from "../questions";
import {
  PUSH_OUTAGE_QUESTION_MS,
  PUSH_OUTAGE_HOLD_MS,
  askAboutPushOutage,
  holdPush,
  parkForPushOutage,
  pushRefused,
  pushOutageCause,
  pushWorked,
} from "./push-outage";
import { tempStore } from "../../test/pglite";

const REPOSITORY = "pmdroid/paws-app";
const DENIED =
  "remote: Permission to pmdroid/paws-app.git denied to paws-helper[bot].\nfatal: unable to access 'https://github.com/pmdroid/paws-app.git/': The requested URL returned error: 403";
const MINUTE = 60_000;

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

function setJob(db: Db, id: number, values: { status?: pgSchema.JobStatus; runAt?: number }) {
  return db.run((q) => q.exec(q.orm.update(q.t.job).set(values).where(eq(q.t.job.id, id))));
}

async function lane() {
  const { db, close } = await tempStore();
  open.push(close);
  const jobs = [];
  for (const [index, name] of ["a", "b", "c"].entries()) {
    await insertQueuedItem(db, { id: `item-${name}`, sessionKey: `ses-${name}`, now: 0 });
    await beginImplementRun(db, `item-${name}`, 1);
    jobs.push(
      await enqueueJob(db, {
        queue: JOB_KIND.merge,
        jobKey: `merge:item-${name}`,
        payload: { itemId: `item-${name}` },
        now: 10 + index,
      }),
    );
  }
  return { db, jobs: jobs as [number, number, number] };
}

async function claim(db: Db, now: number) {
  return await claimNextJob(db, {
    workerId: "worker",
    leaseMs: MINUTE,
    now,
    queues: [JOB_KIND.merge],
  });
}

async function attempt(
  db: Db,
  now: number,
  pushes: (jobId: number) => "refused" | "works",
  repository = REPOSITORY,
): Promise<{ id: number; pushed: boolean; held?: boolean } | null> {
  const job = await claim(db, now);
  if (!job) return null;
  try {
    await holdPush(db, repository, job.id);
    if (pushes(job.id) === "refused")
      throw new Error("push failed", { cause: new CodeHostError("push_outage", DENIED) });
    await pushWorked(db, repository, now);
    await setJob(db, job.id, { status: "done" });
    return { id: job.id, pushed: true };
  } catch (caught) {
    const error = pushOutageCause(caught);
    if (!error) throw caught;
    const outage = await pushRefused(db, {
      repository,
      error,
      jobId: job.id,
      installationUrl: "https://github.com/settings/installations/2",
      now,
    });
    expect(await parkForPushOutage(db, job, outage!, now)).toBe("parked");
    return { id: job.id, pushed: false, held: error.held };
  }
}

describe("a push outage", () => {
  test("a denied push holds every merge push, fails nothing and asks nothing", async () => {
    const { db, jobs } = await lane();
    const first = await attempt(db, 100, () => "refused");
    expect(first).toEqual({ id: jobs[0], pushed: false, held: false });
    expect(await attempt(db, 101, () => "works")).toEqual({
      id: jobs[1],
      pushed: false,
      held: true,
    });
    expect(await attempt(db, 102, () => "works")).toEqual({
      id: jobs[2],
      pushed: false,
      held: true,
    });

    expect(await getPushOutage(db, REPOSITORY)).toMatchObject({
      startedAt: 100,
      failedProbes: 0,
      nextProbeAt: 100 + MINUTE,
      probeJobId: jobs[0],
      lastError: DENIED,
    });
    for (const id of jobs) {
      const job = (await getJob(db, id))!;
      expect(job.status).toBe("pending");
      expect(job.attempts).toBe(0);
      expect(job.payload).toMatchObject({
        pushOutage: REPOSITORY,
      });
      const itemId = (job.payload as { itemId: string }).itemId;
      expect((await db.run((q) => mergeWaitsSteps(q, [itemId]))).get(itemId)?.reason).toBe(
        "push_outage",
      );
    }
    for (const name of ["a", "b", "c"]) {
      expect((await getWorkItem(db, `item-${name}`))?.state).toBe("running");
      expect(await findOpenQuestion(db, `ses-${name}`)).toBeNull();
    }
    expect(await listOpenQuestions(db)).toEqual([]);
  });

  test("a probe and held pushes wait for their own retry deadlines across repeated refusals", async () => {
    const { db, jobs } = await lane();
    const clock = new FakeClock(100);
    const park = () => attempt(db, clock.now(), () => "refused");
    await park();
    await park();
    await park();
    const waits = () => db.run((q) => mergeWaitsSteps(q, ["item-a", "item-b", "item-c"]));
    const dueWaits = () => db.run((q) => dueWaitsSteps(q, clock.now()));
    const before = await waits();
    const first = clock.now() + MINUTE;
    const hold = clock.now() + PUSH_OUTAGE_HOLD_MS;
    for (const [itemId, due] of [
      ["item-a", first],
      ["item-b", hold],
      ["item-c", hold],
    ] as const)
      expect(before.get(itemId)).toMatchObject({
        reason: "push_outage",
        lookAt: due,
        deadlineAt: due,
        atDeadline: "retry",
      });
    clock.advance(MINUTE - 1);
    expect(await dueWaits()).toEqual([]);
    expect(await claim(db, clock.now())).toBeNull();
    expect(await waits()).toEqual(before);
    clock.advance(1);
    expect(await dueWaits()).toMatchObject([{ itemId: "item-a", atDeadline: "retry" }]);
    expect(await park()).toMatchObject({ id: jobs[0], held: false });
    const next = clock.now() + 2 * MINUTE;
    expect(await dueWaits()).toEqual([]);
    expect((await waits()).get("item-a")).toMatchObject({
      since: 100,
      deadlineAt: next,
      lookAt: next,
      atDeadline: "retry",
    });
    expect((await getJob(db, jobs[0]))?.runAt).toBe(next);
    await setJob(db, jobs[1], { runAt: clock.now() });
    expect(await park()).toMatchObject({ id: jobs[1], held: true });
    expect((await waits()).get("item-b")?.deadlineAt).toBe(hold + MINUTE);
    expect((await getPushOutage(db, REPOSITORY))?.probeJobId).toBe(jobs[0]);
    expect(await listOpenQuestions(db)).toEqual([]);
  });

  test("success clears the running probe and its held items without releasing another repository", async () => {
    const { db, jobs } = await lane();
    const clock = new FakeClock(100);
    await attempt(db, clock.now(), () => "refused");
    await attempt(db, clock.now(), () => "refused");
    clock.advance(1);
    await attempt(db, clock.now(), () => "refused", "acme/other");
    clock.advance(MINUTE - 1);
    expect(await attempt(db, clock.now(), () => "works")).toEqual({ id: jobs[0], pushed: true });
    const left = await db.run((q) => mergeWaitsSteps(q, ["item-a", "item-b", "item-c"]));
    expect([...left.keys()]).toEqual(["item-c"]);
    expect(left.get("item-c")?.deadlineAt).toBe(clock.now() + 1);
    expect((await getJob(db, jobs[1]))?.runAt).toBe(clock.now());
    expect((await getJob(db, jobs[2]))?.runAt).toBe(clock.now() + 1);
  });

  test("a late park cannot restore a cleared outage or claim another worker's job", async () => {
    const { db, jobs } = await lane();
    const clock = new FakeClock(100);
    await attempt(db, clock.now(), () => "refused");
    const outage = (await getPushOutage(db, REPOSITORY))!;
    const stale = (await claim(db, clock.now()))!;
    const active = (await claim(db, clock.now()))!;
    await pushWorked(db, REPOSITORY, clock.now());
    expect(await parkForPushOutage(db, active, outage, clock.now())).toBe("parked");
    expect((await getJob(db, jobs[2]))?.runAt).toBe(clock.now());
    clock.advance(MINUTE);
    const replacement = (await claim(db, clock.now()))!;
    expect(replacement.id).toBe(stale.id);
    expect(await parkForPushOutage(db, stale, outage, clock.now())).toBe("lost");
    expect((await getJob(db, stale.id))?.lockedBy).toBe(replacement.lockedBy);
    expect((await db.run((q) => mergeWaitsSteps(q, ["item-a", "item-b", "item-c"]))).size).toBe(0);
  });

  test("one probe retries after 1, 2 and 5 minutes, then every 10 minutes", async () => {
    const { db, jobs } = await lane();
    await attempt(db, 100, () => "refused");
    await attempt(db, 101, () => "works");
    await attempt(db, 102, () => "works");
    const probes: number[] = [];
    let now: number;
    for (let index = 0; index < 5; index++) {
      now = (await getPushOutage(db, REPOSITORY))!.nextProbeAt;
      expect(await claim(db, now - 1)).toBeNull();
      const tried = await attempt(db, now, () => "refused");
      expect(tried).toMatchObject({ id: jobs[0], pushed: false, held: false });
      probes.push(now);
    }
    expect(probes).toEqual([1, 3, 8, 18, 28].map((minutes) => 100 + minutes * MINUTE));
    expect((await getPushOutage(db, REPOSITORY))?.failedProbes).toBe(5);
  });

  test("the first push that works ends it and the held pushes run in queue order", async () => {
    const { db, jobs } = await lane();
    await attempt(db, 100, () => "refused");
    await attempt(db, 101, () => "works");
    await attempt(db, 102, () => "works");
    const probeAt = (await getPushOutage(db, REPOSITORY))!.nextProbeAt;
    const ran: number[] = [];
    const pushed = (id: number) => {
      ran.push(id);
      return "works" as const;
    };
    expect(await attempt(db, probeAt, pushed)).toEqual({ id: jobs[0], pushed: true });
    expect(await getPushOutage(db, REPOSITORY)).toBeNull();
    expect(await attempt(db, probeAt + 1, pushed)).toEqual({ id: jobs[1], pushed: true });
    expect(await attempt(db, probeAt + 2, pushed)).toEqual({ id: jobs[2], pushed: true });
    expect(ran).toEqual(jobs);
  });

  test("a held job takes the probe over when the probe's item stopped", async () => {
    const { db, jobs } = await lane();
    await attempt(db, 100, () => "refused");
    await attempt(db, 101, () => "works");
    await setJob(db, jobs[0], { status: "cancelled" });
    await setJob(db, jobs[1], { runAt: 0 });
    expect(await attempt(db, 105, () => "works")).toEqual({ id: jobs[1], pushed: true });
    expect(await getPushOutage(db, REPOSITORY)).toBeNull();
  });

  test("the workspace question opens after an hour and closes when pushes work again", async () => {
    const { db, jobs } = await lane();
    const hour = 100 + PUSH_OUTAGE_QUESTION_MS;
    await attempt(db, 100, () => "refused");
    await attempt(db, 101, () => "works");
    await attempt(db, 102, () => "works");
    expect(await askAboutPushOutage(db, REPOSITORY, hour - 1)).toBe("not_yet");
    expect(await findOpenQuestion(db, "ses-a")).toBeNull();

    expect(await askAboutPushOutage(db, REPOSITORY, hour)).toBe("asked");
    const question = (await findOpenQuestion(db, "ses-a"))!;
    expect(question).toMatchObject({ kind: "push-outage", itemId: "item-a" });
    expect(question.body).toContain("https://github.com/settings/installations/2");
    expect(question.body).toContain("denied to paws-helper[bot]");
    expect(await askAboutPushOutage(db, REPOSITORY, hour + 10 * MINUTE)).toBe("already");
    for (const name of ["b", "c"]) expect(await findOpenQuestion(db, `ses-${name}`)).toBeNull();
    expect((await getWorkItem(db, "item-a"))?.state).toBe("running");
    expect((await listOpenQuestions(db)).map((row) => row.id)).toEqual([question.id]);

    await setJob(db, jobs[0], { runAt: 0 });
    await attempt(db, hour + 11 * MINUTE, () => "works");
    expect((await getQuestion(db, question.id))?.cancelledAt).toBe(hour + 11 * MINUTE);
    expect(await findOpenQuestion(db, "ses-a")).toBeNull();
  });
});
