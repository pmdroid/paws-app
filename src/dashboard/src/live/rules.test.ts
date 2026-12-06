import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  applyWorkItemEvent,
  approveCloseoutBypassChecks,
  beginImplementRun,
  closeLinkAsk,
  enqueueOutbox,
  finishCloseoutProgress,
  insertLinkAsk,
  insertQueuedItem,
  saveCloseoutBypassChecks,
  upsertCloseoutStep,
  type CloseoutStepWrite,
  type Db,
} from "../../../db";
import { parseIssueDetailResponse } from "../contract";
import { handleStatusRequest } from "../server/handler";
import recorded from "../../test/recorded-rulecheck.json";
import { RULECHECK_RESULT_ID } from "../rulecheck-report";
import { createLiveStatusProvider } from "./provider";
import { seed as insertRows } from "../../../../test/pglite-fixtures";
import { tempStore } from "../../../../test/pglite";

const open: (() => Promise<void>)[] = [];
const homes: string[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const NOW = 1_700_000_000_000;
const BASE = "d".repeat(40);
const HEAD = "c".repeat(40);
const DIGEST = "sha256:" + "e".repeat(64);
const PROBE_SHA = "sha256:" + "a".repeat(64);

/**
 * A fake Closeout result as `src/closeout-spec` writes it: one command check, then each rule's
 * probe as a command step with `probeArgv`, an evidence record listing the probe's hash, a rule
 * whose paths matched nothing, and the bypass ask Paws opened for the failed rules.
 */
async function seed(): Promise<{ db: Db; home: string }> {
  const { db, close } = await tempStore();
  open.push(close);
  const home = mkdtempSync(join(tmpdir(), "paws-rules-"));
  homes.push(home);
  const item = await insertQueuedItem(db, {
    id: "ENG-7",
    title: "Rules",
    sessionKey: "ses_7",
    now: NOW,
  });
  await beginImplementRun(db, item.id, NOW);
  await applyWorkItemEvent(db, item.id, "blocking_question");
  const identity = {
    taskId: item.id,
    base: BASE,
    head: HEAD,
    policyDigest: DIGEST,
    policyPath: ".agents/closeout.yaml",
  };
  const hex = DIGEST.slice("sha256:".length);
  const step = (
    id: string,
    state: CloseoutStepWrite["state"],
    ordinal: number,
    rule: boolean,
    exitCode: number | null,
  ): CloseoutStepWrite => ({
    id,
    kind: "command",
    state,
    command: rule
      ? `bun .agents/probes/${id}.ts --base ${BASE} --head ${HEAD} --repo .`
      : "bun run test",
    detail: state === "skipped" ? "no changed path matches" : null,
    attempt: state === "skipped" ? 0 : 1,
    timeoutSeconds: 120,
    startedAt: NOW,
    finishedAt: NOW + 1_200,
    exitCode,
    timedOut: false,
    timeoutReason: null,
    truncated: false,
    logPath: state === "skipped" ? null : `logs/${hex}/${HEAD}/${id}/1.log`,
    evidencePath: state === "skipped" ? null : `evidence/${hex}/${HEAD}/${id}/1.json`,
    findings: null,
    ordinal,
    durationMs: 1_200,
  });
  const steps = [
    step("api-contract", "failed", 0, true, 1),
    step("migrations-append-only", "passed", 1, true, 0),
    step("restart-and-ask-from-loop", "failed", 2, true, 1),
    step("runner-protocol-docs", "skipped", 3, true, null),
    step("test", "passed", 4, false, 0),
  ];
  for (const entry of steps) {
    await upsertCloseoutStep(db, item.id, identity, entry, NOW);
    if (entry.evidencePath === null) continue;
    const file = join(home, "closeout", "evidence", item.id, ...entry.evidencePath.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        recordType: "command",
        itemId: entry.id,
        artifacts: [
          { path: entry.logPath, sha256: "sha256:" + "f".repeat(64) },
          ...(entry.command.includes("--repo .")
            ? [{ path: `probes/${PROBE_SHA}/${entry.id}.ts`, sha256: PROBE_SHA }]
            : []),
        ],
      }),
    );
  }
  await finishCloseoutProgress(db, item.id, identity, "exhausted", NOW + 2_000);
  await enqueueOutbox(db, {
    target: "linear",
    op: "activity",
    orderingKey: "ses_7",
    idempotencyKey: `${item.id}:verdict:${HEAD}:exhausted`,
    payload: {
      sessionId: "ses_7",
      kind: "response",
      body: "Closeout: exhausted\nItems:\n- api-contract (rule): failed attempt 1 — probe exited 1; P1 finding: No removed field.",
    },
    now: NOW + 2_000,
  });
  const ask = async (questionId: string, checkId: string, at: number, status: string) => {
    await insertRows(db, (q) =>
      q.orm.insert(q.t.question).values({
        id: questionId,
        itemId: item.id,
        sessionId: "ses_7",
        kind: "link",
        body: "Closeout needs your decision",
        status,
        createdAt: at,
      }),
    );
    await insertLinkAsk(db, {
      questionId,
      itemId: item.id,
      kind: "bypass",
      headCommit: HEAD,
      link: `https://paws.example/status/issues/ENG-7#closeout`,
      title: "Closeout needs your decision.",
      detail: `Closeout stopped: ${checkId} failed.`,
      answerers: ["delegator"],
      createdAt: at,
    });
    await saveCloseoutBypassChecks(db, questionId, [
      { id: checkId, kind: "rule", state: "failed", attempt: 1, message: "probe exited 1" },
    ]);
  };
  await ask("q-bypassed", "restart-and-ask-from-loop", NOW + 3_000, "answered");
  await approveCloseoutBypassChecks(db, "q-bypassed", {
    checks: [{ checkId: "restart-and-ask-from-loop", reason: "The loop owns this call already." }],
    approvedBy: "user-1",
    approvedByName: "Ada Lovelace",
    now: NOW + 4_000,
  });
  await closeLinkAsk(db, "q-bypassed", { reason: "cancelled", now: NOW + 4_000 });
  await ask("q-waiting", "api-contract", NOW + 5_000, "open");
  return { db, home };
}

describe("rule results in the issue resources", () => {
  test("the item detail carries each rule's probe hash, exit code, duration and decision", async () => {
    const { db, home } = await seed();
    const response = await handleStatusRequest(new Request("http://127.0.0.1/api/issues/ENG-7"), {
      store: db,
      env: {},
      closeoutHome: home,
    });
    const parsed = parseIssueDetailResponse(await response!.json());
    if (!parsed.ok) throw new Error(parsed.error);
    const verdict = parsed.response.verdicts[0]!;
    const rules = verdict.checks.filter((check) => check.kind === "rule");
    expect(
      rules.map((rule) => [rule.id, rule.state, rule.probeSha256, rule.exitCode, rule.elapsedMs]),
    ).toEqual([
      ["api-contract", "failed", PROBE_SHA, 1, 1_200],
      ["migrations-append-only", "passed", PROBE_SHA, 0, 1_200],
      ["restart-and-ask-from-loop", "failed", PROBE_SHA, 1, 1_200],
    ]);
    expect(rules[0]?.approval).toEqual({
      state: "waiting",
      questionId: "q-waiting",
      head: HEAD,
      by: null,
      reason: null,
      at: null,
    });
    expect(rules[1]?.approval).toBeUndefined();
    expect(rules[2]?.approval).toEqual({
      state: "bypassed",
      questionId: null,
      head: HEAD,
      by: "Ada Lovelace",
      reason: "The loop owns this call already.",
      at: new Date(NOW + 4_000).toISOString(),
    });
    expect(verdict.checks.find((check) => check.id === "test")?.probeSha256).toBeUndefined();
    expect(verdict.skippedRules).toEqual(["runner-protocol-docs"]);
    expect(verdict.attempts?.at(-1)?.skippedRules).toEqual(["runner-protocol-docs"]);
    expect(verdict.attempts?.at(-1)?.checks[0]?.approval?.state).toBe("waiting");
  });

  test("a rule's probe output loads like a check's log", async () => {
    const { db, home } = await seed();
    const provider = createLiveStatusProvider(db, { pawsHome: home });
    expect(
      await provider.checkLog({ itemId: "ENG-7", attempt: 1, checkId: "api-contract" }),
    ).toEqual({ stdout: "", stderr: "" });
  });

  test("without the evidence record the probe hash is null", async () => {
    const { db } = await seed();
    const detail = await createLiveStatusProvider(db, { env: {} }).issue("ENG-7");
    expect(detail?.verdicts[0]?.checks[0]?.probeSha256).toBeNull();
  });
});

test("the issue and its log use only the matching recorded Rulecheck verdict", async () => {
  const { db, home } = await seed();
  const provider = createLiveStatusProvider(db, { pawsHome: home, env: {} });
  const dir = join(home, "runs", "ENG-7");
  mkdirSync(dir, { recursive: true });
  const reportPath = join(dir, "closeout-verdict.json");
  const checkLog = { itemId: "ENG-7", attempt: 1, checkId: RULECHECK_RESULT_ID };
  const lastChecks = async () =>
    (await provider.issue("ENG-7"))?.verdicts[0]?.attempts?.at(-1)?.checks;
  writeFileSync(reportPath, JSON.stringify({ ...recorded, taskId: "ENG-7", base: BASE }));
  expect((await lastChecks())?.find((check) => check.id === RULECHECK_RESULT_ID)).toBeUndefined();
  expect(await provider.checkLog(checkLog)).toBeNull();

  writeFileSync(
    reportPath,
    JSON.stringify({ ...recorded, taskId: "ENG-7", base: BASE, head: HEAD }),
  );
  const rulecheck = (await lastChecks())?.find((check) => check.id === RULECHECK_RESULT_ID);
  expect(rulecheck).toMatchObject({ state: "failed", detail: "2 findings (enforce)" });
  expect(rulecheck?.stdout).toBeUndefined();
  const log = await provider.checkLog(checkLog);
  expect(JSON.parse(log!.stdout).findings.map(({ path }: { path: string }) => path)).toEqual([
    "test/checks-finish.test.ts",
    "test/runner-wake.test.ts",
  ]);
  writeFileSync(
    reportPath,
    JSON.stringify({
      ...recorded,
      taskId: "ENG-7",
      base: BASE,
      head: HEAD,
      rulecheck: { ...recorded.rulecheck, baselineAllowed: true },
    }),
  );
  expect((await lastChecks())?.find((check) => check.id === RULECHECK_RESULT_ID)).toMatchObject({
    state: "passed",
    detail: "2 findings allowed by new baseline entries (high-risk approval before merge)",
  });
  expect(JSON.parse((await provider.checkLog(checkLog))!.stdout).findings).toEqual(
    recorded.rulecheck.findings,
  );
});
