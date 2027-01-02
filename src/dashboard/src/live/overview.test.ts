import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  appendCloseoutOutput,
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  enqueueJob,
  enqueueOutbox,
  enterMergeQueue,
  insertLinkAsk,
  insertQueuedItem,
  markRun,
  saveCandidateRiskSteps,
  recordAccountObservation,
  recordSessionActivitySteps,
  upsertCloseoutStep,
  type Db,
  type Job,
  type MessageAbout,
  type Q,
  type Steps,
} from "../../../db";
import { parseOverviewResponse, type OverviewResponse } from "../contract";
import { render } from "../client/render";
import { LINK_ASK_ANCHORS } from "../client/link-ask";
import { createLiveStatusProvider } from "./provider";
import { seed, withoutForeignKeys } from "../../../../test/pglite-fixtures";
import { tempStore } from "../../../../test/pglite";
import { queriesDuring } from "../../../../test/query-log";

const NOW = 1_700_000_000_000;
const HEAD = "7f65200aa1b2c3d4";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function database() {
  const { db, close } = await tempStore();
  open.push(close);
  return db;
}

async function fixture(): Promise<Db> {
  const db = await database();
  await insertQueuedItem(db, { id: "ENG-1", title: "Queued", sessionKey: "s1", now: NOW - 9_000 });
  await insertQueuedItem(db, { id: "ENG-2", title: "Running", sessionKey: "s1", now: NOW - 8_000 });
  await beginImplementRun(db, "ENG-2", NOW - 7_900);
  const identity = { taskId: "ENG-2", base: "b".repeat(40), head: HEAD, policyDigest: "sha256:p" };
  await upsertCloseoutStep(
    db,
    "ENG-2",
    { ...identity, policyPath: null },
    {
      id: "test",
      cause: "result",
      kind: "command",
      state: "failed",
      command: "bun test",
      detail: null,
      attempt: 1,
      timeoutSeconds: null,
      startedAt: NOW - 7_000,
      finishedAt: NOW - 6_900,
      exitCode: 1,
      timedOut: false,
      timeoutReason: null,
      truncated: false,
      logPath: null,
      evidencePath: null,
      findings: null,
      ordinal: 0,
    },
    NOW - 6_900,
  );
  await appendCloseoutOutput(
    db,
    "ENG-2",
    { ...identity, policyPath: null },
    "test",
    "stderr",
    "check output that only the issue page reads",
    false,
    NOW - 6_900,
  );
  await insertQueuedItem(db, { id: "ENG-3", title: "Merging", sessionKey: "s1", now: NOW - 7_000 });
  await beginImplementRun(db, "ENG-3", NOW - 6_900);
  await enterMergeQueue(db, "ENG-3", {
    phase: "merge_queue",
    baseSha: "b".repeat(40),
    wipCommit: "c".repeat(40),
  });
  await insertQueuedItem(db, { id: "ENG-4", title: "Risky", sessionKey: "s1", now: NOW - 6_000 });
  await beginImplementRun(db, "ENG-4", NOW - 5_900);
  await applyWorkItemEvent(db, "ENG-4", "blocking_question");
  await seed(db, (q) =>
    q.orm.insert(q.t.question).values({
      id: "q-risk",
      itemId: "ENG-4",
      sessionId: "s1",
      kind: "link",
      body: "High-risk changes",
      status: "open",
      createdAt: NOW - 5_000,
    }),
  );
  await insertLinkAsk(db, {
    questionId: "q-risk",
    itemId: "ENG-4",
    kind: "risk",
    headCommit: HEAD,
    link: "https://paws.example/status/issues/ENG-4#risk",
    title: "High-risk changes in 7f65200 need your approval.",
    detail: "High-risk paths changed: `src/auth/session.ts`.",
    answerers: ["delegator"],
    createdAt: NOW - 5_000,
  });
  await db.run((q) =>
    saveCandidateRiskSteps(q, {
      itemId: "ENG-4",
      head: HEAD,
      base: "base",
      tier: "high",
      paths: ["src/auth/session.ts"],
      classifiedAt: NOW - 5_000,
    }),
  );
  await insertQueuedItem(db, {
    id: "ENG-5",
    title: "Held review",
    sessionKey: "s1",
    now: NOW - 4_000,
  });
  await beginImplementRun(db, "ENG-5", NOW - 3_900);
  await applyWorkItemEvent(db, "ENG-5", "turn_ended");
  await enqueueJob(db, {
    queue: "run.reverify",
    payload: { itemId: "ENG-5", reviewerFault: "reviewer-key" },
    runAt: NOW + 900_000,
    now: NOW - 3_000,
  });
  for (const [index, id] of ["ENG-6", "ENG-7"].entries()) {
    await insertQueuedItem(db, {
      id,
      title: `Stopped ${index}`,
      sessionKey: "s1",
      now: NOW - 2_000,
    });
    await applyWorkItemEvent(db, id, "cancel", { now: NOW - 1_000 });
  }
  return db;
}

function overviewHtml(overview: OverviewResponse): string {
  return render({
    route: { view: "overview" },
    phase: "ready",
    overview,
    error: null,
    engineUrl: null,
  }).content;
}

function section(html: string, heading: string, next: string): string {
  return html.slice(html.indexOf(`id="${heading}"`), html.indexOf(`id="${next}"`));
}

describe("overview resource", () => {
  test("draws Overview from its own resource", async () => {
    const db = await fixture();
    await bindWorkItemRepository(db, "ENG-2", {
      owner: "acme",
      repo: "dashboard",
      remoteUrl: "https://github.com/acme/dashboard.git",
    });
    const live = createLiveStatusProvider(db, { now: () => new Date(NOW), env: {} });
    const parsed = parseOverviewResponse(JSON.parse(JSON.stringify(await live.overview())));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(overviewHtml(parsed.response)).toContain('id="needs-heading"');
    expect(parsed.response.issues.map((issue) => issue.id)).toEqual([
      "ENG-7",
      "ENG-6",
      "ENG-5",
      "ENG-4",
      "ENG-3",
      "ENG-2",
      "ENG-1",
    ]);
    expect(parsed.response.mergeQueueCount).toBe(1);
    expect(parsed.response.issues.find((item) => item.id === "ENG-2")).toMatchObject({
      repository: "acme/dashboard",
    });
    expect(overviewHtml(parsed.response)).toContain("acme/dashboard");
    expect(parsed.response.issues.find((issue) => issue.id === "ENG-2")?.verdict?.decision).toBe(
      (await live.issue("ENG-2"))?.verdicts[0]?.decision,
    );
  });

  describe("items of one issue and recent cancelled work", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const read = async (db: Db) => {
      const live = createLiveStatusProvider(db, { now: () => new Date(NOW), env: {} });
      const parsed = parseOverviewResponse(await live.overview());
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.response;
    };
    const item = async (db: Db, id: string, title: string, now: number, key = id) => {
      await insertQueuedItem(db, { id, title, sessionKey: id, now });
      await seed(db, (q) =>
        q.orm.update(q.t.workItem).set({ linearIdentifier: key }).where(eq(q.t.workItem.id, id)),
      );
    };
    const ask = (db: Db, itemId: string) =>
      seed(db, (q) =>
        q.orm.insert(q.t.question).values({
          id: `q-${itemId}`,
          itemId,
          sessionId: itemId,
          body: `Question of ${itemId}`,
          status: "open",
          createdAt: NOW - 1_000,
        }),
      );

    test("an open question of the newer item lists that item alone", async () => {
      const db = await database();
      await item(db, "old", "Old", NOW - 9_000, "ENG-1");
      await applyWorkItemEvent(db, "old", "cancel", { now: NOW - 8_000 });
      await item(db, "new", "New", NOW - 7_000, "ENG-1");
      await beginImplementRun(db, "new", NOW - 6_000);
      await applyWorkItemEvent(db, "new", "blocking_question", { now: NOW - 5_000 });
      await ask(db, "new");
      const { issues, questions } = await read(db);
      expect(issues).toMatchObject([{ id: "ENG-1", title: "New", status: { means: "person" } }]);
      expect(questions.map(({ id }) => id)).toEqual(["q-new"]);
    });

    test("two finished items give the newer one, also when the older changed last", async () => {
      const db = await database();
      await item(db, "old", "Old", NOW - 9_000, "ENG-1");
      await item(db, "new", "New", NOW - 7_000, "ENG-1");
      await applyWorkItemEvent(db, "new", "cancel", { now: NOW - 6_000 });
      await applyWorkItemEvent(db, "old", "cancel", { now: NOW - 1_000 });
      expect((await read(db)).issues).toMatchObject([{ id: "ENG-1", title: "New" }]);
    });

    test("an older item stays out when the newer one finished too long ago to list", async () => {
      const db = await database();
      await item(db, "old", "Old", NOW - 9 * DAY, "ENG-1");
      await item(db, "new", "New", NOW - 8 * DAY, "ENG-1");
      await applyWorkItemEvent(db, "new", "cancel", { now: NOW - 8 * DAY });
      await applyWorkItemEvent(db, "old", "cancel", { now: NOW - 1_000 });
      await ask(db, "old");
      const { issues, questions } = await read(db);
      expect(issues).toEqual([]);
      expect(questions).toEqual([]);
    });

    test("work cancelled within 7 days comes on top of the 5 that finished last", async () => {
      const db = await database();
      for (const [id, age] of [
        ["ENG-10D", 10 * DAY],
        ["ENG-3D", 3 * DAY],
        ["ENG-NOW", 1_000],
      ] as const) {
        await item(db, id, id, NOW - 11 * DAY);
        await applyWorkItemEvent(db, id, "cancel", { now: NOW - age });
      }
      for (let index = 1; index <= 6; index += 1) {
        const id = `ENG-${index}`;
        await item(db, id, id, NOW - index * 10_000);
        await seed(db, (q) =>
          q.orm.update(q.t.workItem).set({ state: "merged" }).where(eq(q.t.workItem.id, id)),
        );
      }
      expect((await read(db)).issues.map(({ id }) => id).sort()).toEqual(
        ["ENG-1", "ENG-2", "ENG-3", "ENG-4", "ENG-5", "ENG-3D", "ENG-NOW"].sort(),
      );
    });
  });

  test("reports a negative awake time as 0 active and still passes the contract", async () => {
    const db = await fixture();
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ awakeMs: -300 }).where(eq(q.t.workItem.id, "ENG-2")),
    );
    const live = createLiveStatusProvider(db, { now: () => new Date(NOW), env: {} });
    const parsed = parseOverviewResponse(JSON.parse(JSON.stringify(await live.overview())));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.issues.find((issue) => issue.id === "ENG-2")?.activeMs).toBe(0);
  });

  test("Paused offers Resume and Needs you offers Retry", async () => {
    const db = await fixture();
    const paused = "ENG-2";
    const failed = "ENG-8";
    const pausedRun = (
      await db.run((q) => q.all(q.orm.select().from(q.t.run).where(eq(q.t.run.itemId, paused))))
    )[0]!;
    await markRun(db, pausedRun.id, "ended", NOW - 500);
    await applyWorkItemEvent(db, paused, "pause", { now: NOW - 400 });
    await applyWorkItemEvent(db, "ENG-1", "pause", { now: NOW - 300 });
    await insertQueuedItem(db, { id: failed, title: "Failed", sessionKey: "s1", now: NOW - 600 });
    await beginImplementRun(db, failed, NOW - 500);
    await applyWorkItemEvent(db, failed, "run_failed", {
      now: NOW - 400,
      reason: "Question owner is stale\nInternal details",
    });
    for (const [id, state] of [
      ["ENG-9", "completed"],
      ["ENG-10", "merged"],
    ] as const) {
      await insertQueuedItem(db, { id, title: state, sessionKey: "s1", now: NOW - 500 });
      await seed(db, (q) =>
        q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id)),
      );
    }

    const live = createLiveStatusProvider(db, { now: () => new Date(NOW), env: {} });
    const parsed = parseOverviewResponse(await live.overview());
    if (!parsed.ok) throw new Error(parsed.error);
    const overview = parsed.response;
    const pausedItem = overview.issues.find((item) => item.id === paused)!;
    expect(pausedItem.workItemId).toBe(paused);
    expect(pausedItem.version).toBeNumber();
    expect(overview.issues.find((issue) => issue.id === failed)?.workItemId).toBeUndefined();
    const attention = () => section(overviewHtml(overview), "needs-heading", "active-heading");
    const resting = section(overviewHtml(overview), "paused-heading", "done-heading");
    const html = attention();
    expect(resting).toContain('aria-label="Paused"');
    expect(html).not.toContain('aria-label="Paused"');
    expect(resting).toContain(
      `href="/issues/${paused}#execution-controls" aria-label="Resume: ${paused}">Resume</a>`,
    );
    expect(resting).toContain(
      'href="/issues/ENG-1#execution-controls" aria-label="Resume: ENG-1">Resume</a>',
    );
    expect(html).toContain('aria-label="Failed"');
    expect(html).not.toContain("Internal details");
    expect(html).toContain(`href="/issues/${failed}" aria-label="Retry: ${failed}">Retry</a>`);
    for (const id of ["ENG-6", "ENG-7", "ENG-9", "ENG-10"])
      expect(html).not.toContain(`data-overview-open="${id}"`);
    expect(overviewHtml(overview)).toContain('data-overview-open="ENG-10"');

    overview.questions.push({
      id: "q-failed",
      itemId: failed,
      title: "Choose an owner",
      linkAsk: null,
    });
    expect(attention()).toContain('href="/issues/ENG-8#issue-questions"');
    expect(attention()).not.toContain("Retry");
  });

  test("a failed standalone issue pins Retry to the exact work item and version", async () => {
    const db = await database();
    const id = "failed-native";
    await insertQueuedItem(db, { id, now: NOW - 600 });
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ linearIssueId: null, linearIdentifier: null, sessionKey: null })
        .where(eq(q.t.workItem.id, id)),
    );
    await beginImplementRun(db, id, NOW - 500);
    const failed = await applyWorkItemEvent(db, id, "run_failed", { now: NOW - 400 });
    const live = createLiveStatusProvider(db, { now: () => new Date(NOW), env: {} });
    const parsed = parseOverviewResponse(await live.overview());
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.issues[0]).toMatchObject({
      workState: "failed",
      workItemId: id,
      version: failed.version,
    });
  });

  test("keeps the risk decision card anchor and does not call a held reviewer check failed", async () => {
    const db = await fixture();
    const overview = await createLiveStatusProvider(db, {
      now: () => new Date(NOW),
      env: {},
    }).overview();
    const html = overviewHtml(overview);
    const attention = html.slice(html.indexOf('id="needs-heading"')).split("</section>")[0]!;
    expect(attention).toContain(`/issues/ENG-4#${LINK_ASK_ANCHORS.risk}`);
    expect(overview.questions).toMatchObject([
      {
        id: "q-risk",
        itemId: "ENG-4",
        title: "High-risk changes in 7f65200 need your approval.",
        linkAsk: {
          kind: "risk",
          title: "High-risk changes in 7f65200 need your approval.",
          detail: "High-risk paths changed: `src/auth/session.ts`.",
        },
      },
    ]);
    expect(overview.issues.find((issue) => issue.id === "ENG-5")).toMatchObject({
      state: "verifying",
      verdict: { decision: "running" },
    });
    expect(attention).not.toContain("ENG-5");
    expect(section(html, "active-heading", "done-heading")).toContain("ENG-5");
  });

  test("reads no check output, evidence, CI rounds, agent Closeout or merge queue detail", async () => {
    const db = await fixture();
    const live = createLiveStatusProvider(db, { now: () => new Date(NOW), env: {} });
    let body = "";
    const overview = await queriesDuring(db, async () => {
      body = JSON.stringify(await live.overview());
    });
    const detail = await queriesDuring(db, async () => {
      for (const issue of (await live.issues()).issues) await live.issue(issue.id);
      await live.mergeQueue();
    });
    const wholeStep = /SELECT \* FROM closeout_step|"stdout".* from "closeout_step"/s;
    const unrelated = [
      wholeStep,
      /\bstdout\b/,
      /FROM "?evidence\b/i,
      /FROM "?ci_round\b/i,
      /FROM "?agent_closeout_event\b/i,
      /FROM "?closeout_round\b/i,
      /FROM "?visual_review_mark\b/i,
      /FROM "?work_item_merge_settings\b/i,
    ];
    for (const pattern of unrelated)
      expect(overview.filter((sql) => pattern.test(sql))).toEqual([]);
    expect(detail.some((sql) => wholeStep.test(sql))).toBe(true);
    expect(detail.some((sql) => /FROM "?agent_closeout_event\b/i.test(sql))).toBe(true);
    expect(detail.some((sql) => /FROM "?work_item_merge_settings\b/i.test(sql))).toBe(true);
    expect(overview.length).toBeLessThan(detail.length);
    expect(body).not.toContain("check output that only the issue page reads");
  });

  test("the inbox gets one bounded event of each issue, and none of an issue in a shared or hidden session", async () => {
    const db = await fixture();
    const post = (itemId: string | null, about: MessageAbout | undefined, body: string, at = NOW) =>
      db.run((q) =>
        recordSessionActivitySteps(q, {
          ...{ itemId, sessionId: "s1", sourceKey: `post:${body}`, about, body },
          ...{ kind: "thought", now: at },
        }),
      );
    await post("ENG-6", "closed", "a".repeat(320));
    await post(null, "closed", "words that name no issue");
    await post("ENG-1", undefined, "only an update");
    const read = (sessionIds: string[]) =>
      createLiveStatusProvider(db, {
        ...{ now: () => new Date(NOW), env: {}, sessionIds },
      }).overview();
    const parsed = parseOverviewResponse(await read(["s1"]));
    if (!parsed.ok) throw new Error(parsed.error);
    const events = parsed.response.issues.map(({ id, inbox }) => [id, inbox?.kind, inbox?.text]);
    expect(events).toContainEqual(["ENG-6", "closed", "a".repeat(240)]);
    expect(events).toContainEqual(["ENG-7", "closed", "Closed"]);
    expect(events).toContainEqual(["ENG-1", undefined, undefined]);
    expect(JSON.stringify(parsed.response)).not.toMatch(/name no issue|only an update/);
    const hidden = await read([]);
    expect(hidden.issues).toEqual([]);
    expect(JSON.stringify(hidden)).not.toContain("aaaa");
  });

  test("lists only the reader's sessions", async () => {
    const db = await fixture();
    await insertQueuedItem(db, { id: "ENG-9", title: "Elsewhere", sessionKey: "s2", now: NOW });
    const mine = await createLiveStatusProvider(db, {
      now: () => new Date(NOW),
      env: {},
      sessionIds: ["s2"],
    }).overview();
    expect(mine.issues.map((issue) => issue.id)).toEqual(["ENG-9"]);
    expect(mine.questions).toEqual([]);
    expect(mine.mergeQueueCount).toBe(0);
  });

  test("reads only the merge jobs of the issues it shows, for every reader scope", async () => {
    const db = await fixture();
    await insertQueuedItem(db, { id: "ENG-8", title: "Other team", sessionKey: "s2", now: NOW });
    await beginImplementRun(db, "ENG-8", NOW - 500);
    await enterMergeQueue(db, "ENG-8", {
      phase: "merge_queue",
      baseSha: "b".repeat(40),
      wipCommit: "d".repeat(40),
    });
    await enqueueJob(db, {
      queue: "github.merge",
      payload: {
        itemId: "ENG-8",
        summary: "Closeout: accepted",
        result: {
          outcome: "exhausted",
          base: "b".repeat(40),
          head: HEAD,
          fixAttempts: 2,
          evaluations: 3,
          checks: [],
        },
        head: HEAD,
      },
      now: NOW - 400,
    });
    const jobs: Job[] = [];
    const watched = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== "run") return Reflect.get(target, key, receiver);
        return async (...args: Parameters<Db["run"]>) => {
          const result: unknown = await target.run(...args);
          if (Array.isArray(result))
            for (const row of result)
              if (row && typeof row === "object" && "queue" in row && "attempts" in row)
                jobs.push(row as Job);
          return result;
        };
      },
    });
    const scopes = [undefined, ["s1"], ["s2"], ["s1", "s2"], []];
    const read = (store: Db, sessionIds: string[] | undefined) =>
      createLiveStatusProvider(store, { now: () => new Date(NOW), env: {}, sessionIds }).overview();
    const before = await Promise.all(scopes.map((scope) => read(db, scope)));
    const queues = ["github.merge", "github.merge.ready", "run.start", "run.reverify"];
    for (let start = 0; start < 50_000; start += 5_000)
      await seed(db, (q) =>
        q.orm.insert(q.t.job).values(
          Array.from({ length: 5_000 }, (_, index) => ({
            queue: queues[(start + index) % queues.length]!,
            payload: { itemId: `GHOST-${start + index}`, summary: "Closeout: accepted" },
            runAt: NOW - 100,
            status: "done" as const,
            createdAt: NOW - 50,
            finishedAt: NOW - 50,
          })),
        ),
      );
    for (const [index, scope] of scopes.entries()) {
      jobs.length = 0;
      const after = await read(watched, scope);
      expect(after).toEqual(before[index]!);
      const shown = new Set(after.issues.map((issue) => issue.id));
      expect(
        jobs.filter((job) => !shown.has(String((job.payload as { itemId?: unknown }).itemId))),
      ).toEqual([]);
      expect(jobs.every((job) => job.queue.startsWith("github.merge"))).toBe(true);
      expect(jobs.length).toBeLessThanOrEqual(shown.size * 2);
    }
    expect(before[2]!.issues.find((issue) => issue.id === "ENG-8")?.verdict?.decision).toBe(
      "exhausted",
    );
    expect(before[1]!.issues.some((issue) => issue.id === "ENG-8")).toBe(false);
    expect(before[4]!.issues).toEqual([]);
  });

  test("reads rows keyed by the reader's visible items, not unrelated ones", async () => {
    const db = await fixture();
    let rows = 0;
    const counted: Db = {
      ...db,
      run: <T>(body: (q: Q) => Steps<T>) =>
        db.run(function* (q): Steps<T> {
          const steps = body(q);
          let next = steps.next();
          while (!next.done) {
            const value: unknown = yield next.value;
            if (next.value.kind === "all" && Array.isArray(value)) rows += value.length;
            next = steps.next(value);
          }
          return next.value;
        }),
    };
    const cost = async (sessionIds: string[]) => {
      rows = 0;
      let body = "";
      const sql = await queriesDuring(db, async () => {
        body = JSON.stringify(
          await createLiveStatusProvider(counted, {
            now: () => new Date(NOW),
            env: {},
            sessionIds,
          }).overview(),
        );
      });
      return { body, cost: { sql: sql.length, rows, bytes: body.length } };
    };
    const scopes = [["s1"], ["s1", "s3"], []];
    const before = [];
    for (const scope of scopes) before.push(await cost(scope));
    for (let index = 0; index < 40; index++) {
      const id = `OTHER-${index}`;
      await insertQueuedItem(db, { id, title: id, sessionKey: "s2", now: NOW - 100 });
      await beginImplementRun(db, id, NOW - 90);
      await enqueueOutbox(db, {
        target: "linear",
        op: "activity",
        orderingKey: "s2",
        idempotencyKey: `${id}:pr:${index + 1}`,
        payload: { body: `https://github.com/acme/app/pull/${index + 1}` },
        now: NOW - 80,
      });
    }
    for (const [index, scope] of scopes.entries()) {
      const after = await cost(scope);
      expect(after.body).toBe(before[index]!.body);
      expect(after.cost).toEqual(before[index]!.cost);
    }
    expect(before[0]!.cost.rows).toBeGreaterThan(0);
    const all = await createLiveStatusProvider(db, {
      now: () => new Date(NOW),
      env: {},
    }).overview();
    expect(all.issues.filter((issue) => issue.id.startsWith("OTHER-")).length).toBe(40);
    expect(all.issues.find((issue) => issue.id === "OTHER-3")?.pr?.number).toBe(4);
  });

  test("overview omits setup facts even when workspace setup is complete", async () => {
    const db = await database();
    const read = () =>
      createLiveStatusProvider(db, { now: () => new Date(NOW), env: {} }).overview();
    await withoutForeignKeys(db);
    const runner = {
      workspaceId: "ws",
      ownerUserId: "owner",
      status: "active" as const,
      createdAt: 0,
    };
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.workspaceGithubConnection).values({
          workspaceId: "ws",
          generation: 1,
          secretId: "secret-1",
          installationId: "42",
          repositories: '["pmdroid/paws-app"]',
        }),
      (q) =>
        q.orm.insert(q.t.runner).values([
          { ...runner, id: "box", name: "box" },
          { ...runner, id: "old", name: "old", status: "revoked", revokedAt: 1 },
        ]),
      (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId: "old", agent: "claude" }),
    );
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.agentAccount).values({
          id: "account",
          workspaceId: "ws",
          agent: "claude",
          label: "Team",
          enabled: 1,
          createdAt: NOW,
          updatedAt: NOW,
        }),
      (q) =>
        q.orm.insert(q.t.agentAccountBinding).values({
          id: "binding",
          workspaceId: "ws",
          accountId: "account",
          agent: "claude",
          runnerId: "box",
          quotaScope: "account",
          createdAt: NOW,
        }),
    );
    await recordAccountObservation(db, {
      bindingId: "binding",
      source: "sign_in",
      sourceId: "sign-in",
      observedAt: NOW,
      now: NOW,
      state: "ok",
      clears: ["auth"],
    });
    await insertQueuedItem(db, { id: "ENG-1", title: "First", sessionKey: "s1", now: NOW });
    expect(await read()).not.toHaveProperty("setup");
  });

  test("the parser accepts an overview without setup", async () => {
    const db = await database();
    const body = JSON.parse(
      JSON.stringify(await createLiveStatusProvider(db, { env: {} }).overview()),
    );
    expect(parseOverviewResponse(body).ok).toBe(true);
    delete body.setup;
    expect(parseOverviewResponse(body).ok).toBe(true);
  });
});
