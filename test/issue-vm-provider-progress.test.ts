import { afterEach, expect, test } from "bun:test";
import {
  insertIssueVmSteps,
  issueVmByIdSteps,
  latestItemIssueVmSteps,
  moveIssueVmSteps,
} from "../src/db";
import { issueVmPhaseSteps, itemIssueVmAttemptsSteps } from "../src/issue-vm";
import { createIssueVmProgressReporter } from "../src/issue-vm/provider-progress";
import type { VmLifecycleStage, VmWords } from "../src/plugins";
import { VM_LIFECYCLE_STAGES } from "../src/plugins/api";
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
      line: "The runner installation did not complete.",
      failure: {},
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

  const OPERATIONS = { sleeping: "sleep", waking: "wake", removing: "delete" } as const;
  async function vms() {
    const handle = await connect();
    handles.push(handle);
    const { db } = handle;
    await withoutForeignKeys(db);
    return async (itemId: string, stage: VmLifecycleStage, words?: VmWords) => {
      const operation = Object.hasOwn(OPERATIONS, stage)
        ? OPERATIONS[stage as keyof typeof OPERATIONS]
        : "create";
      const row = { workspaceId: "workspace", memberUserId: "member", provider: "boat" };
      const id = await db.run((q) => insertIssueVmSteps(q, { ...row, itemId, now: NOW }));
      const move = (set: Parameters<typeof moveIssueVmSteps>[1]["set"], generation: number) =>
        db.transaction((q) => moveIssueVmSteps(q, { id, generation, set, now: NOW }));
      const deadlineAt = NOW + 100;
      await move(
        operation === "delete" ? { state: "deleting", deadlineAt } : { operation, deadlineAt },
        0,
      );
      const call = { generation: 1, signal: new AbortController().signal };
      const { report } = createIssueVmProgressReporter(
        ...([db, id, operation, call, () => NOW + 1, words] as const),
      );
      /* Invariant: Reading takes only the saved row, so the provider can be updated or gone by now. */
      const shown = () =>
        db.run(function* (q) {
          return yield* issueVmPhaseSteps(q, yield* latestItemIssueVmSteps(q, itemId), NOW + 2);
        });
      const attempt = async () =>
        (await db.run((q) => itemIssueVmAttemptsSteps(q, itemId))).at(-1)!;
      return { report, move, shown, attempt };
    };
  }

  test("a stage shows the provider's line or the core's, and its phase and time stay the same", async () => {
    const start = await vms();
    const lines = new Set<string>();
    for (const stage of VM_LIFECYCLE_STAGES) {
      const plain = await start(stage, stage);
      await plain.report({ stage });
      const core = (await plain.shown())!;
      expect(core).toMatchObject({ since: NOW + 1, detail: null });
      lines.add(core.line);
      const line = "The VM is ready";
      const worded = await start(`worded-${stage}`, stage, { stages: { [stage]: line } });
      await worded.report({ stage });
      expect(await worded.shown()).toEqual({ ...core, line });
      const other = await start(`other-${stage}`, stage, { failures: { timed_out: { line } } });
      await other.report({ stage });
      expect(await other.shown()).toEqual(core);
    }
    expect(lines.size).toBe(VM_LIFECYCLE_STAGES.length);
  });

  test("a failure shows the provider's line or the core's while the VM stops and after it", async () => {
    const start = await vms();
    const line = "Boat could not confirm that the VM is closed to the internet";
    const toAct = { who: "admin", act: "plugin-settings" } as const;
    const failures = { network_policy: { line, ...toAct } };
    const core = "Network protection could not be verified.";
    const ended = { state: "failed", operation: null, deadlineAt: null, failure: "RAW" } as const;
    for (const [itemId, words, says, failure] of [
      ["worded", { failures }, line, toAct],
      ["plain", undefined, core, {}],
    ] as const) {
      const vm = await start(itemId, "booting", words);
      await vm.report({ stage: "securing_network" });
      await vm.report({ stage: "failed", code: "network_policy" });
      expect(await vm.shown()).toMatchObject({
        ...{ phase: "securing", detail: says, line: says, failure },
      });
      await vm.move(ended, 1);
      expect(await vm.shown()).toMatchObject({
        ...{ phase: "failed", detail: "RAW", line: says, failure },
      });
      expect(await vm.attempt()).toMatchObject({ failure: "RAW", line: says });
    }
    const silent = await start("silent", "booting", { failures });
    await silent.report({ stage: "booting" });
    await silent.move(ended, 1);
    expect(await silent.shown()).toMatchObject({ phase: "failed", line: "Its issue VM failed" });
    expect((await silent.shown())?.failure).toBeUndefined();
    expect((await silent.attempt()).line).toBeUndefined();
  });
});
