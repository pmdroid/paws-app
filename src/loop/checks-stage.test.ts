import { expect, test } from "bun:test";
import {
  createFakeCloseoutGate,
  type CloseoutRunInput,
  type CloseoutVerdict,
  type RulecheckEvaluation,
} from "../closeout";
import { rulecheckPasses, type RulecheckResult } from "../closeout-spec";
import { checksStage, type CheckResults } from "../plugins";
import { runChecksStage } from "./checks-stage";

const base = "a".repeat(40);
const head = "b".repeat(40);
const request = { taskId: "item", worktree: "repo", baseSha: base, headSha: head };

function reports(items: CheckResults["items"]) {
  return { base, head, items };
}

for (const kind of ["command", "rulecheck", "rule"]) {
  test(`${kind} failures produce findings, recorded passes dispatch nothing`, async () => {
    const check = { id: kind + "-1", kind, state: "failed", message: "missing shelf" };
    const calls: string[] = [];
    let recorded: CheckResults | undefined;
    const context = {
      async readCheckResults() {
        calls.push("read");
        return recorded;
      },
      async runChecks() {
        calls.push("run");
        return reports([check]);
      },
    };
    expect(await checksStage.run({ base, head }, context)).toMatchObject({
      kind: "send_back",
      findings: [{ location: check.id, explanation: check.message }],
    });
    recorded = reports([{ ...check, state: "passed" }]);
    expect(await checksStage.run({ base, head }, context)).toEqual({ kind: "pass", evidence: [] });
    expect(calls).toEqual(["read", "run", "read"]);
  });
}

test("missing evidence and a stale response cannot pass", async () => {
  for (const batch of [
    reports([{ id: "rc", kind: "rulecheck", state: "missing", message: "unjudged" }]),
    { ...reports([]), head: base },
    { ...reports([]), base: head },
  ]) {
    expect(
      (
        await checksStage.run(
          { base, head },
          {
            async readCheckResults() {
              return undefined;
            },
            async runChecks() {
              return batch;
            },
          },
        )
      ).kind,
    ).toBe("blocked");
  }
});

function fixture() {
  const gate = createFakeCloseoutGate();
  const commands: string[] = [];
  const rulecheck = { outcome: "clean", findings: [], version: "test", stderrTail: "" };
  let report = JSON.stringify({ required: [], rules: [] });
  return {
    gate,
    commands,
    host: {
      remote: true,
      decide: true,
      reportDir: "unused",
      rulecheckMode: "enforce" as const,
      ownReport: () => true,
      async savedReport(commit: string) {
        expect(commit).toBe(head);
        return report;
      },
      async runRulecheck() {
        commands.push("checks");
        report = JSON.stringify({ rulecheck });
        return undefined;
      },
      async evaluate(input: CloseoutRunInput, recorded: boolean) {
        return recorded ? gate.decide(input) : gate.run(input);
      },
    },
  };
}

test("one runner batch supplies Rulecheck, command and probe receipts and a repeat uses decide", async () => {
  const { gate, commands, host } = fixture();
  const accepted: CloseoutVerdict = {
    decision: "accepted",
    exhausted: false,
    summary: "ready",
    result: {
      taskId: request.taskId,
      outcome: "accepted",
      base,
      head,
      exitCode: 0,
      evaluations: 1,
      fixAttempts: 0,
      summary: "ready",
      decision: {
        specVersion: "0.1",
        decision: "accepted",
        base,
        head,
        gate: "beforePR",
        policy: { absent: false, digest: "trusted", path: null },
        candidate: { model: "m", session: "s", provider: "p" },
        warnings: [],
        items: ["command", "rulecheck", "rule"].map((kind) => ({
          id: kind,
          kind,
          state: "passed",
          message: "ok",
        })),
      },
    },
  };
  gate.next = accepted;
  expect(await runChecksStage(request, host)).toBe(accepted);
  expect(await runChecksStage(request, host)).toBe(accepted);
  expect(commands).toEqual(["checks"]);
  expect(gate.runs).toHaveLength(1);
  expect(gate.runs[0]?.rulecheck).toMatchObject({ outcome: "clean", mode: "enforce" });
  expect(gate.decisions).toEqual(gate.runs);

  const item = accepted.result!.decision!.items[0]!;
  item.state = "failed";
  await expect(runChecksStage(request, host)).rejects.toThrow("disagreed");
  accepted.result!.bypasses = [
    {
      taskId: request.taskId,
      base,
      head,
      checkIds: [item.id],
      policyDigest: "trusted",
      actor: "operator",
      actorName: "Operator",
      questionId: "q",
      reason: "approved",
      at: 1,
    },
  ];
  expect(await runChecksStage(request, host)).toBe(accepted);
  expect(commands).toEqual(["checks"]);
});

test("the stage preserves the Closeout handoff and the original host error", async () => {
  const { gate, host, commands } = fixture();
  gate.next = { decision: "rejected", exhausted: false, summary: "missing shelf" };
  expect(await runChecksStage(request, host)).toBe(gate.next);
  const error = new Error("runner capacity wait");
  await expect(
    runChecksStage(request, {
      ...host,
      async evaluate() {
        throw error;
      },
    }),
  ).rejects.toBe(error);
  expect(commands).toEqual(["checks"]);
});

test("one scan decides again after a restart, and only a report of this work counts", async () => {
  const clean: RulecheckResult = {
    ...{ outcome: "clean", findings: [], version: "0.4.0", stderrTail: "" },
  };
  const finding = {
    path: "src/a.ts",
    ruleId: "R",
    line: 3,
    column: 1,
    remediation: "Use waitFor.",
  };
  const failed: RulecheckResult = {
    ...{ ...clean, outcome: "findings", findingsOmitted: 2 },
    findings: [{ ...finding, severity: "P2" }],
  };
  let commands = 0;
  let saved: string | undefined;
  let own = true;
  let result = clean;
  let observed: RulecheckEvaluation | undefined;
  const check = async (rulecheckMode: RulecheckEvaluation["mode"] = "enforce") =>
    (
      await runChecksStage(request, {
        ...{ remote: true, decide: true, reportDir: "unused", rulecheckMode },
        ownReport: () => own,
        async savedReport() {
          return saved;
        },
        async runRulecheck() {
          commands++;
          saved = JSON.stringify({ rulecheck: result });
          return undefined;
        },
        async evaluate(input: CloseoutRunInput): Promise<CloseoutVerdict> {
          observed = input.rulecheck;
          const passes = observed && rulecheckPasses(observed, observed.mode);
          return {
            decision: passes ? "accepted" : "blocked",
            exhausted: false,
            summary: observed?.outcome ?? "missing",
          };
        },
      })
    ).decision;
  expect(await check()).toBe("accepted");
  expect(await check()).toBe("accepted");
  expect(commands).toBe(1);

  // Security: A clean report of other work is not read. The new run's own report decides, or nothing does.
  own = false;
  expect(await check()).toBe("blocked");
  expect(commands).toBe(2);
  expect(observed).toMatchObject({
    outcome: "unjudged",
    reason: expect.stringContaining("Update the runner"),
  });
  expect(await check("shadow")).toBe("accepted");

  own = true;
  saved = undefined;
  result = failed;
  expect(await check()).toBe("blocked");
  expect(observed).toMatchObject(failed);
  expect(await check("shadow")).toBe("accepted");
  expect(observed).toMatchObject(failed);

  saved = undefined;
  result = { ...failed, baselineAllowed: true };
  expect(await check()).toBe("accepted");
  expect(observed).toMatchObject(result);
});
