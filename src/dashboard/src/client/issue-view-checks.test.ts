import { expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import type { StatusCheck, StatusVerdict } from "../contract";
import { emptyCloseoutView, checkKey } from "./closeout";
import { issueViewChecks } from "./issue-view-checks";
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

test("simple keeps the active checks and blocking reason visible without output drawers", () => {
  const html = issueViewChecks(
    verdict([
      check("test", { liveTail: "only in detailed" }),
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
  expect(html).not.toContain("raw stack trace");
  expect(html).not.toContain("only in detailed");
  expect(html).not.toContain("<details");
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
  expect(first).not.toContain("<details");
  expect(first).toContain("data-follow");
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
      detail: null,
      findings: null,
      stdout: "all tests passed",
      stderr: "",
      truncated: false,
      full: true,
    },
  };
  const result = issueViewChecks(
    verdict([check("test", { state: "passed" })]),
    view,
    null,
    generatedAt,
    true,
  );
  expect(result).toContain("all tests passed");
  expect(result).not.toContain("<details");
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
  }
});
