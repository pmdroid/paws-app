import { afterEach, expect, test } from "bun:test";
import {
  insertIssueVmSteps,
  issueVmByIdSteps,
  latestItemIssueVmSteps,
  moveIssueVmSteps,
} from "../src/db";
import { issueVmPhaseSteps } from "../src/issue-vm";
import { createIssueVmProgressReporter } from "../src/issue-vm/provider-progress";
import { describePglite, withoutForeignKeys, type PgliteTestDb } from "./pglite-fixtures";

const NOW = 1_000_000;
const handles: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
});

describePglite((connect) => {
  test("the dashboard keeps accepted create progress without granting readiness", async () => {
    const handle = await connect();
    handles.push(handle);
    const db = handle.db;
    await withoutForeignKeys(db);
    const id = await db.run((q) =>
      insertIssueVmSteps(q, {
        workspaceId: "workspace",
        memberUserId: "member",
        itemId: "item",
        provider: "exe-dev",
        now: NOW,
      }),
    );
    await db.transaction((q) =>
      moveIssueVmSteps(q, {
        id,
        generation: 0,
        now: NOW,
        set: { operation: "create", deadlineAt: NOW + 100 },
      }),
    );
    let time = NOW + 1;
    const signal = new AbortController();
    const call = { generation: 1, signal: signal.signal };
    const progress = createIssueVmProgressReporter(db, id, "create", call, () => time);
    const stored = () => db.run((q) => issueVmByIdSteps(q, id));
    const dashboard = () =>
      db.run(function* (q) {
        return yield* issueVmPhaseSteps(q, yield* latestItemIssueVmSteps(q, "item"), time);
      });
    expect(await dashboard()).toMatchObject({ phase: "requested" });

    await progress.report({ stage: "securing_network" });
    expect(await dashboard()).toMatchObject({ phase: "securing", since: NOW + 1 });
    time += 1;
    await progress.report({ stage: "booting" });
    expect(await dashboard()).toMatchObject({ phase: "booting", since: NOW + 2 });
    time += 1;
    await progress.report({ stage: "installing_runner" });
    await progress.report({ stage: "booting" });
    time += 1;
    await progress.report({ stage: "installing_runner" });
    await progress.report({ stage: "sleeping" });
    await progress.report({ stage: "ready" } as never);
    const restarted = createIssueVmProgressReporter(db, id, "create", call, () => time);
    await restarted.report({ stage: "allocating" });
    expect(await dashboard()).toMatchObject({ phase: "installing", since: NOW + 3 });
    await restarted.report({ stage: "waiting_for_runner" });
    expect(await dashboard()).toMatchObject({ phase: "connecting" });
    expect(await stored()).toMatchObject({ state: "creating", runnerId: null });

    const injected = { stage: "failed" as const, code: "install_failed" as const, detail: "RAW" };
    await progress.report(injected);
    expect((await stored())?.providerProgress).toEqual({
      stage: "failed",
      code: "install_failed",
      previousStage: "waiting_for_runner",
      generation: 1,
      operation: "create",
      at: time,
    });
    expect(await stored()).toMatchObject({ state: "creating", failure: null });
    expect(await dashboard()).toMatchObject({
      phase: "connecting",
      detail: "The runner installation did not complete.",
    });

    await db.transaction((q) =>
      moveIssueVmSteps(q, {
        id,
        generation: 1,
        now: time,
        set: { operation: "wake", deadlineAt: NOW + 100 },
      }),
    );
    await progress.report({ stage: "booting" });
    expect(await dashboard()).toMatchObject({ phase: "waking", detail: null });
    const generation = (await stored())!.generation;
    const wake = createIssueVmProgressReporter(
      db,
      id,
      "wake",
      { generation, signal: signal.signal },
      () => time,
    );
    time = NOW + 101;
    await wake.report({ stage: "booting" });
    expect((await stored())?.providerProgress?.generation).toBe(1);
    signal.abort();
    time = NOW + 5;
    await wake.report({ stage: "booting" });
    expect((await stored())?.providerProgress?.generation).toBe(1);
  });

  test.each(["sleep", "delete"] as const)(
    "%s progress cannot commit a terminal state",
    async (operation) => {
      const handle = await connect();
      handles.push(handle);
      const db = handle.db;
      await withoutForeignKeys(db);
      const id = await db.run((q) =>
        insertIssueVmSteps(q, {
          workspaceId: "workspace",
          memberUserId: "member",
          itemId: "item",
          provider: "boat",
          now: NOW,
        }),
      );
      const sleeping = operation === "sleep";
      const state = sleeping ? "awake" : "deleting";
      await db.transaction((q) =>
        moveIssueVmSteps(q, {
          id,
          generation: 0,
          now: NOW,
          set: { state, operation: sleeping ? "sleep" : null, deadlineAt: NOW + 100 },
        }),
      );
      const reporter = createIssueVmProgressReporter(
        db,
        id,
        operation,
        { generation: 1, signal: new AbortController().signal },
        () => NOW + 1,
      );
      const stage = sleeping ? "sleeping" : "removing";
      await reporter.report({ stage });
      await reporter.report({ stage: sleeping ? "asleep" : "removed" } as never);
      expect(await db.run((q) => issueVmByIdSteps(q, id))).toMatchObject({
        state,
        deletedAt: null,
        providerProgress: { stage },
      });
    },
  );
});
