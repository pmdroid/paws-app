import { afterEach, describe, expect, test } from "bun:test";
import { getWorkItem, listWorkItems, outsideOriginSteps, wakeFlowSteps } from "../src/db";
import { createLiveStatusProvider, parseIssueDetailResponse } from "../src/dashboard";
import { acceptSignal } from "../src/extensions/signals";
import { reviseWork, saveAndStartWork, WORK_API_PATH } from "../src/work-start";
import { issueWorld, workOn } from "./issue-flow-world";
import type { Files, IssueWorld } from "./issue-flow-world";
import { seed } from "./pglite-fixtures";
import { setState } from "./source-fresh-start";

import {
  ASKS,
  HOUR,
  BO,
  TEXT,
  SIGNAL,
  REPORT,
  sessions,
  send,
  startOf,
  press,
  backlog,
  runsOf,
  savedWork,
  newest,
  WAYS,
} from "./native-work-ways";

const open: IssueWorld[] = [];
afterEach(async () => {
  for (const world of open.splice(0)) await world.end();
});
/* Invariant: No tracker is connected here, so no work has an issue. */
async function worldWith(files: Files | null): Promise<IssueWorld> {
  const world = await issueWorld(files);
  open.push(world);
  return world;
}

describe("work without a tracker issue", () => {
  for (const [name, way] of Object.entries(WAYS)) {
    test(`from ${name} waits for the yes that default.yaml asks for`, async () => {
      const world = await worldWith({ "default.yaml": ASKS });
      const answer = await way.come(world);
      const itemId = await newest(world);
      expect([answer]).toMatchObject([way.waits] as never);
      await world.settle();
      const { key, state } = (await getWorkItem(world.db, itemId))!;
      expect(state).toBe("proposed");
      expect(await runsOf(world, itemId)).toMatchObject([
        { workflow: "default", why: "default", endedAt: null },
      ]);
      await world.decide(key, "go");
      expect((await getWorkItem(world.db, itemId))!.state).toBe("queued");
      expect(await runsOf(world, itemId)).toHaveLength(1);
    });

    test(`from ${name} takes the flow that is part of Paws when there are no files`, async () => {
      const world = await worldWith(null);
      const answer = await way.come(world);
      const itemId = await newest(world);
      expect([answer]).toMatchObject([way.starts] as never);
      expect((await getWorkItem(world.db, itemId))!.state).toBe("queued");
      expect(await runsOf(world, itemId)).toMatchObject([
        { workflow: "paws/issue-to-merge", why: "shipped", endedAt: null },
      ]);
    });

    test(`from ${name} stays saved when its workflow files can't be read, and starts later`, async () => {
      const world = await worldWith(null);
      await seed(world.db, (q) =>
        q.orm
          .insert(q.t.workflowSource)
          .values({ workspaceId: "workspace", repository: "acme/mono" }),
      );
      expect([await way.come(world)]).toMatchObject([way.refused] as never);
      const itemId = await newest(world);
      expect((await getWorkItem(world.db, itemId))!.state).toBe("proposed");
      expect(await runsOf(world, itemId)).toEqual([]);
      expect(await backlog(world)).toContainEqual(expect.objectContaining({ itemId }));
      await world.write({ "default.yaml": ASKS });
      await (way.again?.(world) ?? press(world, itemId));
      expect(await runsOf(world, itemId)).toMatchObject([{ workflow: "default", endedAt: null }]);
      expect((await getWorkItem(world.db, itemId))!.state).toBe("proposed");
    });
  }

  test("a repeated signal adds nothing while the first report waits for a person", async () => {
    const world = await worldWith(null);
    await seed(world.db, (q) =>
      q.orm
        .insert(q.t.workflowSource)
        .values({ workspaceId: "workspace", repository: "acme/mono" }),
    );
    const report = (at: number) =>
      acceptSignal(world.db, "workspace", "extension:sentry", SIGNAL, REPORT, at);
    expect(await report(world.clock.now())).toBe("proposed");
    expect(await report(world.clock.now() + 2 * HOUR)).toBe("repeat");
    const items = await listWorkItems(world.db);
    expect(items.map(({ state }) => state)).toEqual(["proposed"]);
    /* Security: A person still approves the exact commit of a plugin's work before it merges. */
    expect(await world.db.run((q) => outsideOriginSteps(q, items[0]!.id))).not.toBeNull();
    await world.write({});
    expect((await press(world, items[0]!.id)).status).toBe(201);
  });

  test("a second Start of work that waits starts nothing and says it again", async () => {
    const world = await worldWith({ "default.yaml": ASKS });
    const sendOne = () => send(world, WORK_API_PATH, { ...TEXT, clientToken: "one" });
    const first = await sendOne();
    expect(await sendOne()).toEqual(first);
    const itemId = await newest(world);
    expect(await press(world, itemId)).toMatchObject({ status: 200, body: { flow: {} } });
    expect(await runsOf(world, itemId)).toHaveLength(1);
    expect((await startOf(world, itemId)).startedAt).toBeNull();
  });

  test("a yes counts for a proposal that changed after its first Start", async () => {
    const world = await worldWith({ "default.yaml": ASKS });
    const itemId = await savedWork(world, "proposal:changed");
    await press(world, itemId);
    const title = "Sort the whole list";
    const change = { actor: BO, itemId, title, now: world.clock.now() };
    expect(await reviseWork(world.db, change)).toMatchObject({ ok: true });
    await world.settle();
    const { key } = (await getWorkItem(world.db, itemId))!;
    expect(await world.decide(key, "go")).toEqual({ kind: "saved" });
    expect(await getWorkItem(world.db, itemId)).toMatchObject({ state: "queued", title });
    expect((await runsOf(world, itemId)).map(({ state }) => state)).toEqual([
      "replaced",
      "running",
    ]);
  });

  test("merges with its flow, and the run ends with it", async () => {
    const world = await worldWith(null);
    await saveAndStartWork(world.db, { ...TEXT, actor: BO, idempotencyKey: "merge" });
    const { key, id } = (await listWorkItems(world.db))[0]!;
    const work = await workOn(world, key);
    await work.begin();
    await work.event("turn_ended");
    await work.pass("one");
    expect(await work.states()).toMatchObject({ implement: "done", closeout: "done" });
    await setState(world.db, id, "merged");
    await world.db.transaction((q) => wakeFlowSteps(q, id, "merged", world.clock.now()));
    expect(await work.states()).toEqual({
      ...{ implement: "done", closeout: "done", pr: "done", merge: "done" },
    });
    expect((await world.runOf(key)).state).toBe("done");
  });

  test("shows its flow on its page", async () => {
    const world = await worldWith(null);
    await saveAndStartWork(world.db, { ...TEXT, actor: BO, idempotencyKey: "page" });
    const { key } = (await listWorkItems(world.db))[0]!;
    const provider = createLiveStatusProvider(world.db, {
      ...{ env: {}, now: () => new Date(world.clock.now()), sessionIds: await sessions(world) },
      ...{ viewer: BO, runSights: world.sights },
    });
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(await provider.issue(key))));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.issue?.flow).toMatchObject({ title: "Normal issue", why: "shipped" });
  });
});
