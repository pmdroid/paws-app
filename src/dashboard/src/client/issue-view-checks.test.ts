import { expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import type { StatusCheck, StatusVerdict } from "../contract";
import { emptyCloseoutView, checkKey } from "./closeout";
import { agentChecksGroup, issueViewChecks, passCount } from "./issue-view-checks";
import { render } from "./render";

const generatedAt = "2026-12-20T17:50:00.000Z";
function check(id: string, fields?: Partial<StatusCheck>): StatusCheck {
  return {
    id,
    kind: "command",
    state: "running",
    command: "bun test",
    detail: null,
    elapsedMs: 12_000,
    ...fields,
  };
}
function verdict(checks: StatusCheck[]): StatusVerdict {
  return {
    itemId: "ENG-101",
    decision: "running",
    attempt: 2,
    maxAttempts: 3,
    summary: "Running checks",
    failingCheck: null,
    baseSha: null,
    headSha: "7e2cf18",
    sealed: false,
    checks,
    links: [],
  };
}

test("Simple includes the check rows and selection controls in the transcript", () => {
  const html = issueViewChecks(
    verdict([
      check("test", { liveTail: "live test log" }),
      check("lint", { state: "passed" }),
      check("build", { state: "failed", detail: "Build crashed\nraw stack trace" }),
    ]),
    emptyCloseoutView(),
    null,
    generatedAt,
    false,
  );
  expect(html).toContain("Build crashed");
  expect(html).toContain("Tests");
  expect(html).toContain("1 passed");
  expect(html).toContain("raw stack trace");
  expect(html).not.toContain("live test log");
  expect(html).toContain('data-action="issue-check-select"');
  expect(html).toContain("lint");
});

test("detailed keeps selected live output inline and does not expose raw markup or another check", () => {
  const v = verdict([
    check("test", { liveTail: "<script>test line</script>" }),
    check("independent-review", { kind: "review", liveTail: "reviewer output" }),
  ]);
  const view = emptyCloseoutView();
  const first = issueViewChecks(v, view, null, generatedAt, true);
  expect(first).toContain("&lt;script&gt;test line&lt;/script&gt;");
  expect(first).not.toContain("<script>");
  expect(first).not.toContain("reviewer output");
  expect(first).toContain('<details class="issue-fold" role="listitem" id="check-2-test"');
  expect(first).toContain("data-follow");
  expect(first).toContain('aria-controls="issue-live-output"');
  expect(first).toContain("Live log · Tests");
  view.issueCheck = { "ENG-101\n2": "independent-review" };
  const next = issueViewChecks(v, view, null, generatedAt, true);
  expect(next).toContain("reviewer output");
  expect(next).not.toContain("test line");
});

test("a completed check can display the authenticated fetched output directly", () => {
  const view = emptyCloseoutView();
  view.logs = {
    [checkKey("ENG-101", 2, "test")]: {
      status: "loaded",
      checkState: "passed",
      stdout: "all tests passed",
      stderr: "",
      truncated: false,
      full: true,
    },
  };
  view.issueCheck = { "ENG-101\n2": "test" };
  const result = issueViewChecks(
    verdict([check("test", { state: "passed" })]),
    view,
    null,
    generatedAt,
    true,
  );
  expect(result).toContain("all tests passed");
  expect(result).toContain("<small>Passed · 12s</small>");
  view.issueCheck = { "ENG-101\n2": "" };
  const folded = issueViewChecks(
    verdict([check("test", { state: "passed" })]),
    view,
    null,
    generatedAt,
    true,
  );
  expect(folded).not.toContain("all tests passed");
  expect(folded).toContain('data-open="false"');
});

test("agent and Closeout checks have separate pass counts", () => {
  const agent = agentChecksGroup(
    [
      {
        id: "Install",
        state: "passed",
        startedAt: "2026-12-20T17:34:02.000Z",
        finishedAt: "2026-12-20T17:34:20.000Z",
        attempt: 1,
        detail: "Dependencies installed.",
      },
      {
        id: "Notebook tests",
        state: "running",
        startedAt: "2026-12-20T17:49:48.000Z",
        finishedAt: null,
        attempt: 1,
        detail: null,
      },
    ],
    generatedAt,
    (_key, fallback) => fallback,
  );
  expect(agent).toContain("Agent checks <small data-check-count>1 of 2 passed</small>");
  expect(agent).toContain("<small>Passed · 18s</small>");
  expect(agent).toContain("<small>Running · 12s</small>");
  expect(agent).not.toContain("Dependencies installed.");
  expect(agent).toContain("17:49 UTC\nStill running.");
  const accepted = issueViewChecks(
    { ...verdict([check("test", { state: "passed" })]), decision: "accepted" },
    emptyCloseoutView(),
    null,
    generatedAt,
    true,
    { head: null, evidence: [], decisionHref: "" },
  );
  expect(accepted).toContain('data-check-count="1 of 1 passed">1 of 1 passed</small>');
  const running = issueViewChecks(
    verdict([check("test")]),
    emptyCloseoutView(),
    null,
    generatedAt,
    true,
    { head: null, evidence: [], decisionHref: "" },
  );
  expect(running).toContain('data-check-count="Running">Running</small>');
  expect(passCount(["failed", "passed", "passed"])).toBe("1 failed, 2 passed");
  expect(passCount(["passed", "passed", "running"])).toBe("2 of 3 passed");
});

test("both issue modes retain the real pull request and important decision UI", () => {
  const fixture = fullStatusFixture();
  const route = { view: "issues", id: "ENG-101" } as const;
  const data = pageData(fixture, route);
  const issue = data.issue!;
  issue.verdicts = [verdict([check("test", { liveTail: "checking session" })])];
  for (const issuesView of ["simple", "detailed"] as const) {
    const html = render({
      phase: "ready",
      error: null,
      engineUrl: null,
      ...data,
      issueViewMode: issuesView,
    }).content;
    expect(html).toContain(`data-issue-view="${issuesView}"`);
    expect(html).not.toContain("Every event");
    expect(html).toContain("Issue stages");
    const main = String(html)
      .split('data-issue-slot="main"')[1]!
      .split('data-issue-slot="rail"')[0]!;
    expect(main).toContain("Live log");
    expect(main).toContain("checking session");
    expect(main.indexOf('id="issue-closeout"')).toBeGreaterThan(
      main.indexOf("issue-transcript-heading"),
    );
    expect(String(html).split('data-issue-slot="rail"')[1]).not.toContain('id="issue-closeout"');
  }
});

test("Simple folds successful checks while keeping the count and the logs accessible", () => {
  const passed = verdict([check("test", { state: "passed" }), check("lint", { state: "passed" })]);
  const simple = issueViewChecks(passed, emptyCloseoutView(), null, generatedAt, false);
  expect(simple).toContain("2 of 2 passed");
  expect(simple).toContain('id="issue-closeout-body" hidden');
  expect(issueViewChecks(passed, emptyCloseoutView(), null, generatedAt, true)).toContain(
    "2 of 2 passed",
  );
});

test("verify stages show the registered name, verdict, findings and evidence without shell output", () => {
  const stage = check("export", {
    kind: "verify",
    command: "Export <validator>",
    state: "failed",
    detail: "Sent back for fixes",
    findings: "P1: Missing <file>\nEvidence replay · abc",
  });
  const html = issueViewChecks(verdict([stage]), emptyCloseoutView(), null, generatedAt, true);
  expect(html).toContain("Export &lt;validator&gt;");
  expect(html).toContain("Failed · 12s");
  expect(html).toContain("Sent back for fixes");
  expect(html).toContain("Missing &lt;file&gt;");
  expect(html).toContain("Evidence replay · abc");
  expect(html).not.toContain("closeout review --independent");
  expect(html).not.toContain("Output stream");
  const blocked = issueViewChecks(
    verdict([{ ...stage, state: "blocked", detail: "Waiting for input", findings: null }]),
    emptyCloseoutView(),
    null,
    generatedAt,
    false,
  );
  expect(blocked).toContain("Blocked · 12s");
  expect(blocked).toContain("Waiting for input");
  expect(blocked).toContain("does not count as a failed round");
});
