import { expect, test } from "bun:test";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  recordSessionActivitySteps,
  setLinearPluginPathSteps,
} from "../src/db";
import { createFakeTracker } from "../src/linear";
import { deliverLinearOutbox, Orchestrator } from "../src/loop";
import { noteQueued, type WaitNoteState } from "../src/loop/wait-notes";
import type { ItemWait } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { FINEAR, startFinear } from "./finear";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { wireSourceHost } from "./wire-sources";

async function delegatedIssue() {
  const finear = await startFinear();
  const store = await tempStore();
  const { db } = store;
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workspace).values({
        id: "workspace",
        linearOrganizationId: finear.organization,
        name: "Acme",
        createdAt: 1,
      }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "ada",
        linearUserId: finear.person,
        name: "Ada",
        email: "ada@example.com",
      }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId: "ada",
        role: "admin",
        source: "manual",
        active: 1,
        checkedAt: Date.now(),
        revokedAt: null,
      }),
  );
  await db.transaction((q) =>
    setLinearPluginPathSteps(q, {
      workspaceId: "workspace",
      mode: "plugin",
      changedBy: "ada",
      now: Date.now(),
    }),
  );
  const wiring = await wireSourceHost(db, {
    env: { LINEAR_WEBHOOK_SECRET: FINEAR.webhookSecret },
    linearPlugin: true,
    linearWebhooks: true,
    linearFetch: finear.fetch,
    secrets: {
      seal: (_name, value) => `sealed:${value}`,
      open: (_name, text) => text.slice("sealed:".length),
    },
  });
  finear.deliverTo((request) =>
    wiring.linearPath!.route(request, async () => new Response("old path", { status: 401 })),
  );
  const { clientId, clientSecret, callbackUrl } = FINEAR;
  await wiring.host.saveSettings("workspace", "linear", { clientId, clientSecret });
  const signIn = await wiring.host.connect("workspace", "linear", { userId: "ada", callbackUrl });
  if (!signIn.ok || signIn.kind !== "redirect") throw new Error("Expected a Linear sign-in.");
  const code = await finear.approve(signIn.url);
  const state = new URL(signIn.url).searchParams.get("state")!;
  expect(
    await wiring.host.callback("linear", {
      query: { state, code },
      callbackUrl,
      userId: "ada",
    }),
  ).toMatchObject({ ok: true });

  const linked = await wiring.linearSource!.signedIn({
    workspaceId: "workspace",
    userId: "ada",
    linearUserId: finear.person,
    organizationId: finear.organization,
  });
  expect(linked).toBe(true);

  const issue = await finear.createIssue("Count widgets");
  await finear.delegate(issue.id);
  await finear.settle();
  await wiring.intake.drain();

  const clock = new FakeClock(Date.now());
  const outbox = new OutboxDispatcher(db, clock);
  const tracker = createFakeTracker();
  outbox.setHandler((row, context) =>
    deliverLinearOutbox(row, tracker, async () => {}, context, db),
  );
  const orchestrator = new Orchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, clock),
    outbox,
    clock,
    pawsRoot: tempHome(),
    tracker,
    scheduling: async () => ({}),
  });
  const item = async () => (await db.run((q) => q.one(q.orm.select().from(q.t.workItem))))!;
  return {
    db,
    item,
    async waits(wait: Partial<ItemWait> & Pick<ItemWait, "kind">) {
      const { id, version, issueKey } = await item();
      await (orchestrator as unknown as { noteWaits(waits: ItemWait[]): Promise<void> }).noteWaits([
        { itemId: id, sessionId: null, identifier: issueKey, version, ...wait } as ItemWait,
      ]);
    },
    async queued() {
      const { id } = await item();
      await noteQueued(
        (orchestrator as unknown as { waitNoteState(): WaitNoteState }).waitNoteState(),
        [id],
      );
    },
    async shown() {
      while ((await outbox.tick()).length) await outbox.idle();
      await wiring.sessionMirror.deliver();
      const sessions = await finear.sessions();
      expect(sessions).toHaveLength(1);
      const [session] = sessions;
      return {
        status: session!.status,
        bodies: session!.activities.nodes.map(({ content }) => content.body),
        summary: session!.summary,
        plan: session!.plan,
      };
    },
    async close() {
      await orchestrator.shutdown();
      await wiring.host.stop();
      await wiring.intake.stop();
      await wiring.sessionMirror.stop();
      await store.close();
      await finear.close();
    },
  };
}

test("Linear shows what delegated plugin work waits for, then what the agent does", async () => {
  const work = await delegatedIssue();
  try {
    expect((await work.shown()).bodies).toEqual(["Picked up this issue."]);

    await work.queued();
    expect((await work.shown()).bodies).toContainEqual(
      expect.stringMatching(/^Queued.*Paws starts ENG-1/),
    );

    await work.waits({ kind: "blocked", blockers: ["ENG-9"] });
    const blocked = await work.shown();
    expect(blocked.summary).toBe("ENG-1: waiting for ENG-9");
    expect(blocked.plan).toContainEqual({ content: "Waiting for ENG-9", status: "inProgress" });

    await work.waits({ kind: "runner", position: 2 });
    const runner = await work.shown();
    expect(runner.summary).toBe("ENG-1: 2nd in line for a runner");
    expect(runner.plan).toContainEqual({ content: "Wait for a runner", status: "inProgress" });
    expect(runner.plan).not.toContainEqual(
      expect.objectContaining({ content: "Waiting for ENG-9", status: "inProgress" }),
    );

    const { id, sessionId } = await work.item();
    await beginImplementRun(work.db, id, Date.now());
    await work.db.transaction((q) =>
      recordSessionActivitySteps(q, {
        sessionId,
        itemId: id,
        kind: "thought",
        body: "Reading the issue.",
        sourceKey: "post:reading",
        now: Date.now(),
      }),
    );
    const running = await work.shown();
    expect(running.status).toBe("active");
    expect(running.bodies).toContain("Reading the issue.");
    expect(new Set(running.bodies).size).toBe(running.bodies.length);
  } finally {
    await work.close();
  }
}, 30_000);
