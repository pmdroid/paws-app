import { expect, test } from "bun:test";
import type { DecisionItem } from "../closeout-spec";
import { lastOfParts, lastOfStreams } from "./check-record";
import { buildCheckRecord, formatPullRequestCloseout, type CloseoutBypass } from "./index";
import type { GateResult } from "./types";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

const check = (state: DecisionItem["state"], message: string, more = {}): DecisionItem => ({
  ...{ id: "test", kind: "command", state, message },
  ...more,
});

const approval: CloseoutBypass = {
  ...{ questionId: "q1", taskId: "t", base: BASE, head: HEAD, policyDigest: "sha256:p" },
  ...{ checkIds: ["test"], actor: "paws:u1", actorName: "Ada", reason: "Flaky server", at: 42 },
};

function build(items: DecisionItem[], more: Partial<GateResult> = {}) {
  return buildCheckRecord({
    ...{ outcome: "accepted", base: BASE, head: HEAD },
    decision: { items, warnings: [] } as unknown as GateResult["decision"],
    ...more,
  });
}

const shown = (record: ReturnType<typeof build>) =>
  formatPullRequestCloseout(
    record,
    { fixAttempts: 2, evaluations: 3 },
    "Risk: normal",
    "https://paws.example/item",
  );

test("a passed check keeps its message, whatever words and lines it has", () => {
  const message =
    "Done.\n\nItems:\n- lint (command): failed — not a row\n\nBypassed checks:\n- none";
  const record = build([check("passed", message)]);
  expect(record).toEqual({
    ...{ commit: HEAD, base: BASE, result: "accepted", notes: [] },
    checks: [{ id: "test", name: "test", kind: "command", result: "passed", note: message }],
  });
  expect(shown(record)).toBe(
    `**Closeout: accepted** at \`${HEAD}\` (base \`${BASE}\`) · 2 fix attempts · 3 evaluations · normal\n\n<details><summary>1 checks passed</summary>\n\n| Check | Result |\n| --- | --- |\n| test | ${message.replaceAll("\n", "<br>")} |\n\n</details>`,
  );
});

test("a failed check keeps the last lines of its output within both limits", () => {
  const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);
  const failed = (output: string) =>
    build([check("failed", `command exited 1\n${output}`)], { outcome: "exhausted" }).checks[0]!;
  expect(failed("one\n\ntwo")).toMatchObject({
    ...{ result: "failed", note: "command exited 1", output: "one\n\ntwo" },
  });
  expect(failed(lines.join("\n")).output).toBe(lines.slice(-40).join("\n"));
  expect(failed(Array(10).fill("x".repeat(1000)).join("\n")).output).toBe(
    Array(4).fill("x".repeat(1000)).join("\n"),
  );
  // Why: 3-byte characters don't fill 4096 bytes exactly, so the cut falls inside one.
  expect(failed("€".repeat(3000)).output).toBe("€".repeat(1365));
  expect(build([check("exhausted", "exited 1")]).checks[0]).not.toHaveProperty("output");
});

test("a long last line with a newline after it is cut, not dropped", () => {
  const { output } = build([check("failed", `exited 1\n${"x".repeat(5000)}\n`)]).checks[0]!;
  expect(output).toBe("x".repeat(4096));
});

test("an explanation of several lines stays whole beside the output", () => {
  const item = check("failed", "probe exited 1: first\nsecond", { output: "boom" });
  expect(build([item]).checks[0]).toMatchObject({
    ...{ note: "probe exited 1: first\nsecond", output: "boom" },
  });
  const ci = { run: null, checks: [] };
  expect(build([{ ...item, message: "from CI\nboom", ci }]).checks[0]).toMatchObject({
    ...{ note: "from CI", output: "boom" },
  });
});

test("stdout and stderr share the limits, and one takes what the other leaves", () => {
  const lines = (name: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${name} ${index}`);
  const log = (out: string[], err: string[]) =>
    `STDOUT\n${out.join("\n")}\n\nSTDERR\n${err.join("\n")}\n`;
  const out = lines("out", 39);
  expect(lastOfStreams(log(out, ["err"]))).toBe([...out, "err"].join("\n"));
  expect(lastOfStreams(log(["out"], lines("err", 39)))).toBe(
    ["out", ...lines("err", 39)].join("\n"),
  );
  const both = lastOfStreams(log(lines("out", 99), lines("err", 99))).split("\n");
  expect(both).toEqual([...lines("out", 99).slice(-20), ...lines("err", 99).slice(-20)]);
  const long = lastOfStreams(log(["cause"], ["€".repeat(3000)]));
  expect(long).toStartWith("cause\n€");
  expect(Buffer.byteLength(long)).toBeWithin(4090, 4097);
  expect(lastOfStreams("STDOUT\n\nSTDERR\n")).toBe("");
});

test("a command that prints the line between the streams keeps the end of each part", () => {
  const noise = "e\n".repeat(99);
  const text = lastOfStreams(`STDOUT\nthe cause\n\nSTDERR\n${noise}STDERR\nlast\n`);
  expect(text).toStartWith("the cause\n");
  expect(text).toEndWith("e\nSTDERR\nlast");
  expect(text.split("\n")).toHaveLength(40);
});

test("the logs of several failed jobs share the limits", () => {
  const long = Array.from({ length: 99 }, (_, index) => `b ${index}`);
  const text = lastOfParts(["the first cause\n", "", long.join("\n")]);
  expect(text.split("\n")).toEqual(["the first cause", ...long.slice(-39)]);
});

test("text that Postgres refuses in jsonb is replaced", () => {
  expect(build([check("passed", "a\0b\uD83D")]).checks[0]!.note).toBe("a\uFFFDb\uFFFD");
});

test("a waived check has the person, the reason and the time", () => {
  const failed = check("failed", "command exited 1\nboom", { attempt: 2 });
  const record = build([failed], { bypasses: [approval] });
  expect(record.checks[0]).toMatchObject({
    result: "waived",
    waiver: { by: "Ada", reason: "Flaky server", at: 42, state: "failed", attempt: 2 },
  });
  expect(shown(record)).toContain(
    `- test (command): failed attempt 2 — command exited 1\n  boom\n\nBypassed checks:\n- test: Flaky server — approved by Ada in Paws for head ${HEAD} and policy sha256:p (question q1).`,
  );
  expect(build([check("passed", "exited 0")], { bypasses: [approval] }).checks[0]!.result).toBe(
    "passed",
  );
});

test("a check that is left out says why, and one behind a broken setup is not left out", () => {
  const skippedBy = { profile: "light", route: "docs" };
  const note = "skipped by profile light of route docs";
  const record = build([check("skipped", note, { skippedBy })]);
  expect(record.checks[0]).toMatchObject({ result: "not_needed", note, skippedBy });
  expect(shown(record)).toContain("Skipped by profile `light` of route `docs`: `test`.");
  for (const more of [{ unrun: true }, { code: "setup_failed" }])
    expect(build([check("skipped", "reworded", more)]).checks[0]!.result).toBe("failed");
});

test("a note about a reused result stays out of the record and the pull request", () => {
  const record = build([check("passed", "carried from abc", { withoutReuse: "exited 0" })]);
  expect(record.checks[0]!.note).toBe("exited 0");
  expect(shown(record)).not.toContain("carried");
});

test("the CI run of a check is shown from data, whatever its note says", () => {
  const run = "https://github.com/acme/app/actions/runs/77/job/1";
  const job = { name: "a, `b` c", conclusion: "success", url: null };
  const linked = build([check("passed", "reworded", { ci: { run, checks: [job, job] } })]);
  expect(linked.checks[0]!.ci).toEqual({ run, jobs: 2 });
  expect(shown(linked)).toContain(`| test | from CI run [77](${run}) (2 jobs) |`);
});

test("rulecheck findings are kept as data and shown as before", () => {
  const finding = { ruleId: "no-x", path: "src/a.ts", line: 3, column: 1, remediation: "Use <y>" };
  const item = { ...check("passed", "rulecheck: 2 findings (monitor)"), id: "rulecheck" };
  const record = build([{ ...item, kind: "rulecheck" }], {
    rulecheck: {
      ...{ mode: "shadow", outcome: "findings", findings: [finding], findingsOmitted: 1 },
      ...{ version: null, stderrTail: "" },
    },
  });
  expect(record.checks[0]).toMatchObject({ findings: [finding], findingsOmitted: 1 });
  expect(shown(record)).toContain(
    "rulecheck: 2 findings (monitor)  \n[no-x] src/a.ts:3 — Use &lt;y>  \n…and 1 more on the item page: https://paws.example/item",
  );
});

test("an unjudged rulecheck keeps its error, also without a decision", () => {
  const rulecheck = {
    ...{ mode: "enforce" as const, outcome: "unjudged" as const, findings: [], version: null },
    ...{ reason: "no rules", stderrTail: "cannot read rules\n" },
  };
  const message = "rulecheck: 0 findings (fail) — unjudged: no rules";
  const entry = { id: "rulecheck", result: "failed", note: message, output: "cannot read rules" };
  const item = { ...check("missing", message), id: "rulecheck", kind: "rulecheck" };
  for (const decided of [build([item], { rulecheck }), build([], { rulecheck, decision: null })])
    expect(decided.checks).toMatchObject([entry]);
});

test("rulecheck findings are kept when Closeout makes no decision", () => {
  const finding = { ruleId: "no-x", path: "src/a.ts", line: 3, column: 1, remediation: "Use y" };
  const rulecheck = {
    ...{ mode: "shadow" as const, outcome: "findings" as const, findings: [finding] },
    ...{ version: null, stderrTail: "" },
  };
  const record = build([], { outcome: "blocked", decision: null, error: "moved", rulecheck });
  expect(record).toMatchObject({
    message: "moved",
    checks: [{ id: "rulecheck", result: "passed", findings: [finding] }],
  });
});
