import { afterEach, expect, test } from "bun:test";
import type { GateResult } from "../closeout";
import {
  applyWorkItemEvent,
  beginImplementRun,
  finishCloseoutProgress,
  getWorkItem,
  insertQueuedItem,
  restart,
  saveCheckpoint,
  upsertCloseoutStep,
  type Db,
} from "../db";
import { tempStore } from "../../test/pglite";
import {
  bypassTools,
  failuresOnRecordSteps,
  refusedBypassOffer,
  requestedBypass,
} from "./bypass-request";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const ROUND = { taskId: "item", base: "base", head: "head", policyPath: null, policyDigest: "p" };
const REQUEST = { checks: ["proof"], reason: "Fails on main too." };

async function record(db: Db, states: Record<string, "failed" | "passed">, decision?: string) {
  let ordinal = 0;
  for (const [id, state] of Object.entries(states))
    await upsertCloseoutStep(
      db,
      "item",
      ROUND,
      {
        id,
        cause: "result",
        kind: "command",
        command: id,
        state,
        detail: null,
        attempt: 1,
        startedAt: 1,
        finishedAt: 2,
        timeoutSeconds: 30,
        timedOut: false,
        timeoutReason: null,
        exitCode: state === "passed" ? 0 : 1,
        truncated: false,
        logPath: null,
        evidencePath: null,
        findings: null,
        ordinal: ordinal++,
      },
      2,
    );
  if (decision) await finishCloseoutProgress(db, "item", ROUND, decision, 3);
}

async function turn(states?: Record<string, "failed" | "passed">) {
  const { db, close } = await tempStore();
  open.push(close);
  await insertQueuedItem(db, { id: "item", sessionKey: "session", now: 0 });
  await beginImplementRun(db, "item", 1);
  await saveCheckpoint(db, "item", { phase: "running", baseSha: "base", wipCommit: "head" });
  if (states) await record(db, states, "exhausted");
  const runId = (await getWorkItem(db, "item"))!.currentRunId!;
  const tools = bypassTools({ store: db, itemId: "item", runId });
  return {
    db,
    ask: (args: Record<string, unknown>) => tools.call("request_bypass", args),
    saved: async () => (await getWorkItem(db, "item"))?.checkpoint?.bypassRequest,
  };
}

test("an agent's bypass request is saved with the work and approves nothing", async () => {
  const { ask, saved, db } = await turn({ proof: "failed", lint: "passed" });
  const answer = await ask({ checks: [" proof ", "proof"], reason: " Fails on main too. " });
  expect(answer.isError).toBeUndefined();
  expect(answer.text).toContain("Nothing is bypassed until they approve it.");
  expect(await saved()).toEqual(REQUEST);
  expect((await getWorkItem(db, "item"))?.checkpoint).toMatchObject({
    phase: "running",
    baseSha: "base",
    wipCommit: "head",
  });
});

test.each([
  ["an unknown check", { ...REQUEST, checks: ["prof"] }, "Closeout has no check prof."],
  ["the policy itself", { ...REQUEST, checks: ["policy-valid"] }, "Nobody can bypass policy-valid"],
  ["no check", { ...REQUEST, checks: [] }, "Pass 1 to 10 check ids"],
  ["no reason", { ...REQUEST, reason: "  " }, "Pass a reason"],
])("a bypass request with %s is refused", async (_name, args, message) => {
  const { ask, saved } = await turn({ proof: "failed" });
  expect(await ask(args)).toMatchObject({ isError: true, text: expect.stringContaining(message) });
  expect(await saved()).toBeUndefined();
});

test("a turn that ended can't ask for a bypass", async () => {
  const { db, ask, saved } = await turn({ proof: "failed" });
  await applyWorkItemEvent(db, "item", "turn_ended");
  expect(await ask(REQUEST)).toMatchObject({
    isError: true,
    text: "This agent turn is no longer running.",
  });
  expect(await saved()).toBeUndefined();
});

test("a restart drops the request, so the next turn's failures go back to the agent", async () => {
  const { db, ask, saved } = await turn({ proof: "failed" });
  await ask(REQUEST);
  await restart(db, (await getWorkItem(db, "item"))!, {
    reason: "answer",
    body: "Fix it instead.",
    now: 5,
  });
  expect(await saved()).toBeUndefined();
  expect((await getWorkItem(db, "item"))?.checkpoint?.wipCommit).toBe("head");
});

test("a request covers a result only when it names every failure nobody bypassed yet", () => {
  const result = (states: Record<string, string>, approved: string[] = []) =>
    ({
      decision: { items: Object.entries(states).map(([id, state]) => ({ id, state })) },
      bypasses: approved.length > 0 ? [{ checkIds: approved }] : undefined,
    }) as unknown as GateResult;
  expect(requestedBypass(REQUEST, result({ proof: "failed", lint: "passed" }))).toBe(REQUEST);
  expect(requestedBypass(REQUEST, result({ proof: "exhausted", late: "waiting" }))).toBe(REQUEST);
  expect(requestedBypass(REQUEST, result({ proof: "failed", test: "failed" }))).toBeUndefined();
  expect(requestedBypass(REQUEST, result({ proof: "passed" }))).toBeUndefined();
  expect(
    requestedBypass(REQUEST, result({ proof: "failed", late: "missing" }, ["proof"])),
  ).toBeUndefined();
  expect(requestedBypass(undefined, result({ proof: "failed" }))).toBeUndefined();
});

test("only the recorded failures of the same commit spare the card a second run", async () => {
  const { db, ask } = await turn({ proof: "failed", lint: "passed" });
  const onRecord = (candidate = { base: "base", head: "head" }) =>
    db.run((q) => failuresOnRecordSteps(q, "item", candidate));
  expect(await onRecord()).toBe(false);
  await ask(REQUEST);
  expect(await onRecord()).toBe(true);
  expect(await onRecord({ base: "base", head: "next" })).toBe(false);
  expect(await onRecord({ base: "moved", head: "head" })).toBe(false);
  await record(db, { test: "failed" });
  expect(await onRecord()).toBe(false);
});

test.each([
  [["Bypass proof", "Fix main first"], true],
  [["Waive the failed check", "Stop"], true],
  [["Override Closeout"], true],
  [["Skip proof for now", "Fix it"], true],
  [["Ignore the failing checks"], true],
  [[{ value: "go", label: "Bypass proof" }], true],
  [["Fix main first", "Stop"], false],
  [["Skip the migration", "Keep it"], false],
  [["Skip the check box in the form", "Keep it"], false],
  [["Bypass the cache", "Use the cache"], false],
  [[], false],
])("a question with the options %j is refused: %p", async (options, refused) => {
  const { db } = await turn({ proof: "failed" });
  const answer = await refusedBypassOffer(db, "item", options, true);
  if (refused) expect(answer).toContain("Call request_bypass with the check's id");
  else expect(answer).toBeNull();
});

test("without a page for the card the agent is only told to drop the option", async () => {
  const { db } = await turn();
  const answer = await refusedBypassOffer(db, "item", ["Bypass the check"], false);
  expect(answer).toContain("Ask again without that option.");
  expect(answer).not.toContain("request_bypass");
});
