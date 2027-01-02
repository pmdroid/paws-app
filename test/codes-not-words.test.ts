import { shown } from "../src/dashboard/test/place";
import { afterEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { JOB_KIND, type CloseoutResult, type SlotWait } from "../src/core";
import { issueVmPageView, issueVmSetupView } from "../src/dashboard/src/client/issue-vm-setup";
import type { StatusIssueVm, StatusIssueVmAttempt } from "../src/dashboard/src/contract";
import { createLiveStatusProvider } from "../src/dashboard/src/live/provider";
import {
  applyWorkCommand,
  beginImplementRun,
  enqueueJob,
  enterMergeQueue,
  insertQueuedItem,
  itemStartWaitSteps,
  listOutbox,
  recordItemPullRequest,
  saveItemHolds,
  saveQueuePositions,
  syncSteps,
  type Db,
} from "../src/db";
import { currentPhasesForItemsSteps } from "../src/item-phase";
import { queuedNoticeSteps } from "../src/loop/fix-round-notice";
import type { MergeFacts } from "../src/merge/mergeable";
import { laneTurn, serialMergeStep } from "../src/merge/step";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

/* Why: The second one holds the start of every sentence that Paws once decided from. */
const WORDS = [
  "Zzyzx",
  "could not read. No Closeout policy. Waiting for a free runner. Waiting for an issue VM: the workspace already has 1 of 2. Closed: Closeout: blocked. timed out. Waiting for CI on main abc1234",
];

const MERGEABLE: MergeFacts = {
  ...{ head: "a", headMoved: false, containsMain: true, ci: "green", unresolvedThreads: 0 },
  ...{ accept: { head: "a", policyDigest: "p" }, policyDigest: "p" },
  ...{ protection: "satisfied", riskApproval: "not_required" },
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function store(): Promise<Db> {
  const { db, close } = await tempStore();
  closers.push(close);
  return db;
}

test.each(WORDS)("a merge asks again or stops by the code, not by the words: %s", async (words) => {
  const step = async (unreadable: boolean) =>
    serialMergeStep({
      turn: await laneTurn({
        read: async () => ({
          kind: "facts",
          branch: "paws/eng-1",
          head: "a",
          base: "b",
          containsMain: true,
          readiness: { outcome: "ready" },
          review: "none",
        }),
        facts: () => MERGEABLE,
        rebase: () => expect.unreachable(),
        squash: async (head) => ({
          ...{ merged: false, outcome: "blocked", branch: "paws/eng-1", head, message: words },
          ...(unreadable ? { why: "unreadable" as const } : {}),
        }),
      }),
      queued: true,
      mainMoved: "closeout",
      ciFixes: 0,
      ciFixLimit: 3,
      rebaseBudget: { allowed: true, spent: 0 },
    });
  expect((await step(true)).step).toEqual({ kind: "unreadable", message: words });
  expect((await step(false)).step).toEqual({ kind: "failed", message: words });
});

test.each(WORDS)(
  "only the field says that the issue closed, not the response: %s",
  async (words) => {
    const db = await store();
    const cancel = async (itemId: string, options: { issueClosed?: true }) => {
      await insertQueuedItem(db, { id: itemId, sessionKey: `ses-${itemId}`, now: NOW });
      await applyWorkCommand(
        db,
        { type: "cancel", source: "linear", itemId, requestedAt: NOW },
        NOW,
        words,
        options,
      );
      return db.run((q) => {
        const { outbox } = q.t;
        return q.all(
          q.orm
            .select({ about: outbox.about, delivery: outbox.deliveryKind })
            .from(outbox)
            .where(and(eq(outbox.orderingKey, `ses-${itemId}`), eq(outbox.op, "activity"))),
        );
      });
    };
    expect(await cancel("closed", { issueClosed: true })).toEqual([
      { about: "closed", delivery: "ordered" },
    ]);
    expect(await cancel("stopped", {})).toEqual([{ about: "stopped", delivery: "stop" }]);
  },
);

async function heldRound(words: string, slot?: SlotWait) {
  const db = await store();
  for (const id of ["first", "item"]) await insertQueuedItem(db, { id, sessionKey: id, now: NOW });
  await recordItemPullRequest(db, {
    itemId: "item",
    pullNumber: 7,
    pullUrl: null,
    openedAt: NOW,
  });
  await enqueueJob(db, {
    queue: JOB_KIND.resume,
    jobKey: "round",
    payload: { itemId: "item", reason: "review" },
    now: NOW,
  });
  await saveQueuePositions(db, ["first", "item"], { busy: 1, total: 1 }, NOW);
  await saveItemHolds(
    db,
    [{ itemId: "item", reason: "slot", blockers: [words], ...(slot ? { slot } : {}) }],
    NOW,
  );
  await db.transaction((q) => queuedNoticeSteps(q, "item", NOW));
  const [row] = await listOutbox(db, "pull-notice:item");
  return (row!.payload as { body: string }).body.split("\n")[0];
}

test.each(WORDS)("a fix round names its place in line by the code, not by: %s", async (words) => {
  const notice = "🐾 Paws noticed this: review feedback. Waiting for a runner";
  expect(await heldRound(words, { code: "free_runner" })).toBe(`${notice} (1 item ahead).`);
  expect(await heldRound(words, { code: "starting" })).toBe(`${notice}.`);
  expect(await heldRound(words)).toBe(`${notice}.`);
});

test.each(WORDS)("the phase of work with a ready VM follows the code, not: %s", async (words) => {
  const db = await store();
  const { workspace, queue } = await workspaceWithRunners(db);
  await queue("item");
  const text = async (slot?: SlotWait) => {
    await saveItemHolds(
      db,
      [{ itemId: "item", reason: "slot", blockers: [words], ...(slot ? { slot } : {}) }],
      NOW,
    );
    const phases = await db.run((q) =>
      currentPhasesForItemsSteps(
        q,
        ["item"],
        NOW,
        {
          workspaceId: workspace.id,
          runnerNames: "all",
          issues: "all",
          accessDetail: true,
        },
        () => syncSteps(() => ({ phase: "ready", since: NOW, line: "Starting work" })),
      ),
    );
    return phases.get("item")?.currentPhase.text;
  };
  const starting = "Starting work";
  expect(await text({ code: "starting" })).toBe(starting);
  expect(await text({ code: "free_runner" })).toBe(starting);
  expect(await text({ code: "draining" })).toBe(words);
  expect(await text()).toBe(words);
});

test("a wait from before the codes is an ordinary one until the next look saves its code", async () => {
  const db = await store();
  await insertQueuedItem(db, { id: "item", sessionKey: "item", now: NOW });
  const hold = (slot?: SlotWait) => ({
    ...{ itemId: "item", reason: "slot" as const, blockers: ["Waiting for a free runner"] },
    ...(slot ? { slot } : {}),
  });
  const wait = () => db.run((q) => itemStartWaitSteps(q, "item"));
  await saveItemHolds(db, [hold()], NOW);
  const old = (await wait())!;
  expect(old.line).toBe("Waiting for a free runner");
  expect(old.slot).toBeUndefined();
  await saveItemHolds(db, [hold({ code: "free_runner" })], NOW + 1_000);
  expect(await wait()).toEqual({ ...old, slot: { code: "free_runner" } });
});

const at = (seconds: number) => new Date(NOW + seconds * 1_000).toISOString();

const page = (issueVm: StatusIssueVm, attempts: StatusIssueVmAttempt[]) => {
  const input = {
    ...shown("slot"),
    run: undefined,
    generatedAt: at(60),
    issueVm,
    attempts,
  };
  return { view: issueVmPageView(input)!, setup: issueVmSetupView(input)! };
};

test.each(WORDS)("the VM setup page reads the limit and the timeout from fields: %s", (words) => {
  const none = { provider: "unknown", state: "unknown", since: at(0), detail: words } as const;
  const waiting = { ...none, phase: "waiting", waitText: words } as const;
  const limited = page({ ...waiting, wait: { code: "workspace_limit", inUse: 4, limit: 4 } }, []);
  expect(limited.view.facts).toContainEqual(["Workspace capacity", "4 of 4 in use"]);
  expect(limited.view.message).toStartWith("All 4 workspace VMs are in use.");
  const member = page({ ...waiting, wait: { code: "member_limit", inUse: 1, limit: 2 } }, []);
  expect(member.view.facts).toContainEqual(["Owner capacity", "1 of 2 in use"]);
  const full = page({ ...waiting, wait: { code: "host_full" } }, []);
  expect(full.view.facts).toContainEqual(["Attempt", "1"]);
  expect(full.view.message).toStartWith(words);
  expect(full.setup.attempts.at(-1)?.steps.find((step) => step.state === "current")?.id).toBe(
    "waiting",
  );

  const attempt: StatusIssueVmAttempt = {
    attempt: 1,
    provider: "hetzner",
    providerLabel: "Hetzner Cloud",
    state: "failed",
    runner: null,
    host: null,
    requestedAt: at(0),
    createdAt: at(1),
    packagesAt: null,
    runnerInstallAt: at(2),
    runnerOnlineAt: at(3),
    endedAt: at(50),
    failure: words,
  };
  /* Invariant: The provider can change every line of the page, and what the page shows stays the same. */
  const made = { ...attempt, state: "creating", endedAt: null, failure: null } as const;
  const saidAt = (phase: NonNullable<StatusIssueVm["phase"]>, line: string) => {
    const { view, setup } = page({ ...none, state: "creating", phase, line }, [made]);
    const { label, ...status } = view.status;
    const now = setup.attempts[0]!.steps.find((step) => step.state === "current")!;
    expect([label, now.label]).toEqual([line, line]);
    return { ...view, status, now: now.id };
  };
  const stages = [
    "requested",
    "creating",
    "securing",
    "booting",
    "packages",
    "installing",
  ] as const;
  for (const phase of [...stages, "connecting"] as const)
    expect(saidAt(phase, words)).toEqual(saidAt(phase, "Boat makes the VM"));
  const failed = { ...none, provider: "hetzner", state: "failed", phase: "failed" } as const;
  expect(page(failed, [{ ...attempt, timedOut: true }]).view).toMatchObject({
    heading: expect.stringMatching(/ timed out$/),
    facts: expect.arrayContaining([["Runner", "Timed out"]]),
  });
  const told = page(failed, [{ ...attempt, line: "The VM at Boat was not ready in time" }]).view;
  expect(told.message).toStartWith(
    "The VM at Boat was not ready in time. Paws will replace the VM automatically.",
  );
  expect({ ...told, message: "" }).toEqual({ ...page(failed, [attempt]).view, message: "" });
  expect(page(failed, [attempt]).view).toMatchObject({
    heading: expect.stringMatching(/ failed$/),
    facts: expect.arrayContaining([["Runner", "Failed"]]),
  });
});

async function verdictWith(words: string, result?: CloseoutResult) {
  const db = await store();
  await insertQueuedItem(db, { id: "ENG-1", sessionKey: "ses", now: NOW });
  await beginImplementRun(db, "ENG-1", NOW);
  await enterMergeQueue(db, "ENG-1", { phase: "merge_queue", baseSha: "b", wipCommit: "h" });
  await enqueueJob(db, {
    queue: JOB_KIND.merge,
    payload: { itemId: "ENG-1", head: "h", summary: words, ...(result ? { result } : {}) },
    now: NOW,
  });
  const provider = createLiveStatusProvider(db, { now: () => new Date(NOW), env: {} });
  return (await provider.issue("ENG-1"))!.verdicts[0]!;
}

test.each(WORDS)("a review's result and numbers come from fields, not from: %s", async (words) => {
  const check = { id: "test", kind: "command", state: "passed", message: words };
  const numbers = { base: "base", head: "head", fixAttempts: 1, evaluations: 2 };
  const told = (outcome: CloseoutResult["outcome"]) =>
    verdictWith(words, { ...numbers, outcome, checks: [check] });
  expect(await told("accepted")).toMatchObject({
    ...{ decision: "accepted", attempt: 2, baseSha: "base", headSha: "head" },
    checks: [{ id: "test", state: "passed" }],
  });
  expect((await told("fix_failed")).decision).toBe("blocked");
  expect(await verdictWith(words)).toMatchObject({
    ...{ decision: "accepted", attempt: 1, baseSha: "b", headSha: "h", checks: [] },
  });
});
