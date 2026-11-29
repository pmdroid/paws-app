import { checkLogRevision } from "./closeout";
import {
  openedView,
  fullStatusFixture,
  issueResource,
  pageData,
  type FullStatus,
} from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseIssueDetailResponse } from "../contract";
import {
  checkHash,
  checkKey,
  checkListKey,
  parseCheckHash,
  renderCloseoutChecks,
  testSelectionText,
  type CloseoutView,
} from "./closeout";
import { render } from "./render";
import { themedMarkup } from "./theme";

const css = readFileSync(new URL("./theme.css", import.meta.url), "utf8");

function verdict(id: string) {
  const found = fullStatusFixture().verdicts.find((entry) => entry.itemId === id);
  if (!found) throw new Error(`missing ${id}`);
  return found;
}

function runPage(snapshot: FullStatus = fullStatusFixture()): string {
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    ...pageData(snapshot, { view: "issues", id: "ENG-100" }),
  }).content;
}

describe("closeout checks", () => {
  test("the fixture with attempts passes the contract", () => {
    const detail = issueResource(fullStatusFixture(), "ENG-100");
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(detail)));
    if (!parsed.ok) throw new Error(parsed.error);
    const attempts = parsed.response.verdicts.find((entry) => entry.itemId === "ENG-100")?.attempts;
    expect(attempts?.map((entry) => entry.decision)).toEqual(["rejected", "rejected", "exhausted"]);
  });

  test("opens on the latest attempt and lists every attempt in the switcher", () => {
    const html = renderCloseoutChecks(verdict("ENG-100"), openedView(), null);
    for (const number of [1, 2, 3])
      expect(html).toContain(
        `data-action="closeout-attempt" data-item="ENG-100" data-attempt="${number}"`,
      );
    expect(html).toContain('data-attempt="3" aria-pressed="true"');
    expect(html).toContain('id="check-3-unit"');
    expect(html).not.toContain('id="check-1-unit"');
    const earlier = renderCloseoutChecks(
      verdict("ENG-100"),
      { ...openedView(), attempt: { "ENG-100": 1 } },
      null,
    );
    expect(earlier).toContain('id="check-1-unit"');
    expect(earlier).toContain("Attempt 1<span");
  });

  test("a rebased head's re-check starts its attempt tabs at 1 in a new round", () => {
    const base = verdict("ENG-100");
    const [first, second, third] = base.attempts!;
    const rebased = {
      ...base,
      attempts: [
        { ...first!, round: 1 },
        { ...second!, round: 1 },
        { ...third!, round: 2 },
      ],
    };
    const html = renderCloseoutChecks(rebased, openedView(), null);
    expect(html).toContain('<span class="attempt-round">Round 1</span>');
    expect(html).toContain('<span class="attempt-round">Round 2 · rebased</span>');
    expect(html).toMatch(/data-attempt="3" aria-pressed="true">.*?Attempt 1<span/);
    expect(html).toContain("Exhausted after 1 of 3 attempts in round 2");
    expect(renderCloseoutChecks(base, openedView(), null)).not.toContain("attempt-round");
  });

  test("failed checks start open, passed checks closed, and expand all reflects the rows", () => {
    const failed = renderCloseoutChecks(verdict("ENG-100"), openedView(), null);
    expect(failed).toContain('data-check="unit" aria-expanded="true"');
    expect(failed).toContain('data-check="typecheck" aria-expanded="false"');
    expect(failed).toContain(">Expand all</button>");
    const passed = renderCloseoutChecks(verdict("ENG-101"), openedView(), null);
    expect(passed).not.toContain('aria-expanded="true"');
    expect(passed).toContain('data-action="closeout-attempt"');
    const view: CloseoutView = openedView();
    for (const id of ["typecheck", "unit"]) view.open[checkKey("ENG-100", 3, id)] = true;
    const all = renderCloseoutChecks(verdict("ENG-100"), view, null);
    expect(all).toContain(">Collapse all</button>");
    expect(all).not.toContain('aria-expanded="false"');
  });

  test("a failed test check lists its stored failures and the selection under the check", () => {
    const shown = verdict("ENG-100");
    const failures = Array.from({ length: 23 }, (_, index) => ({
      file: `test/case-${index}.test.ts`,
      name: `case ${index} > adds`,
      message: `expected ${index}\n  at line two`,
      kind: "failed" as const,
    }));
    const withTests = {
      ...shown,
      attempts: shown.attempts!.map((attempt) => ({
        ...attempt,
        checks: attempt.checks.map((check) =>
          check.id === "unit"
            ? {
                ...check,
                failedTests: { total: 30, shown: failures },
                testSelection: {
                  mode: "selected" as const,
                  reasons: ["test/a.test.ts reaches a changed path"],
                  selected: 14,
                  total: 512,
                  base: "3e7f21b9a0c",
                },
              }
            : check,
        ),
      })),
    };
    const html = renderCloseoutChecks(withTests, openedView(), null);
    expect(html).toContain("Ran 14 of 512 test files: affected since 3e7f21b");
    expect(html).toContain("Failed tests (30)");
    expect(html.match(/class="failed-test"/g)).toHaveLength(23);
    expect(html).toContain('<summary>3 more</summary><details class="failed-test">');
    expect(html).toContain('<span class="mono failed-test-file">test/case-0.test.ts</span>');
    expect(html).toContain('<span class="muted failed-test-line">expected 0</span>');
    expect(html).toContain("expected 0\n  at line two</pre>");
    expect(html).toContain("Showing 23 of 30 failed tests.");
    const plain = renderCloseoutChecks(shown, openedView(), null);
    expect(plain).not.toContain("failed-test");
    expect(plain).not.toContain("test-selection");
  });

  test("the selection line names the full suite's reason and drops when nothing is stored", () => {
    const full = {
      mode: "full" as const,
      selected: 0,
      base: "abc",
      reasons: ["package.json changed"],
    };
    expect(testSelectionText(full)).toBe("Ran the full suite: package.json changed");
    expect(testSelectionText({ ...full, reasons: ["a changed", "b changed", "c changed"] })).toBe(
      "Ran the full suite: a changed, and 2 more",
    );
    expect(testSelectionText({ ...full, head: "bbbbbbb" })).toContain("at abc..bbbbbbb");
    expect(
      testSelectionText({ ...full, mode: "selected", selectedBy: "direct", head: "bbbbbbb" }),
    ).toContain("direct tests at abc..bbbbbbb");
    expect(testSelectionText({ ...full, reasons: [] })).toBe("");
    expect(testSelectionText(undefined)).toBe("");
    expect(
      testSelectionText({ mode: "selected", selected: 1, base: "", reasons: ["x reaches"] }),
    ).toBe("Ran 1 test file: affected");
    const graph = { mode: "selected" as const, selected: 2, base: "a".repeat(40), reasons: ["x"] };
    expect(testSelectionText({ ...graph, head: "b".repeat(40), selectedBy: "graph" })).toBe(
      "Ran 2 test files: affected since aaaaaaa..bbbbbbb",
    );
    expect(testSelectionText({ ...graph, selectedBy: "direct" })).toBe(
      "Ran 2 test files: the change's direct tests",
    );
  });

  test("an open row without its output shows the log it loaded when it opened", () => {
    const shown = verdict("ENG-100");
    const bare = {
      ...shown,
      attempts: shown.attempts!.map((attempt) => ({
        ...attempt,
        checks: attempt.checks.map(({ stdout: _stdout, stderr: _stderr, ...check }) => check),
      })),
    };
    const key = checkKey("ENG-100", 3, "unit");
    const withLog = (log: NonNullable<CloseoutView["logs"]>[string]) =>
      renderCloseoutChecks(bare, { ...openedView(), logs: { [key]: log } }, null);

    expect(withLog({ status: "loading", checkState: "failed" })).toContain("Loading output.");
    const tail = withLog({
      status: "loaded",
      checkState: "failed",
      stdout: "",
      stderr: "loaded tail",
      findings: "current loaded findings",
      detail: "current loaded detail",
      truncated: true,
      full: false,
    });
    expect(tail).toContain("loaded tail");
    expect(tail).toContain("current loaded findings");
    expect(tail).toContain("Showing the last 64 KB of each stream.");
    expect(tail).toContain(
      'data-action="check-log-full" data-item="ENG-100" data-attempt="3" data-check="unit"',
    );
    const full = withLog({
      status: "loaded",
      checkState: "failed",
      stdout: "",
      stderr: "whole log",
      truncated: false,
      full: true,
    });
    expect(full).toContain("whole log");
    expect(full).not.toContain('data-action="check-log-full"');
    expect(
      withLog({ status: "error", checkState: "failed", error: "Engine responded 404" }),
    ).toContain("Could not load the log: Engine responded 404");
  });

  test("an open row shows stdout and stderr apart, in color, with its tools", () => {
    const html = renderCloseoutChecks(verdict("ENG-100"), openedView(), null);
    expect(html).toContain('data-stream="stdout"');
    expect(html).toContain('data-stream="stderr"');
    expect(html).toContain('<span class="ansi-bold ansi-fg-1">error</span>');
    expect(html).toContain('data-log="ENG-100:3:unit:stderr"');
    expect(html).toContain('data-action="wrap-output"');
    expect(html).toContain('data-action="copy-check-link"');
    expect(html).toContain('data-action="download-output"');
    expect(html).toContain('class="out whitespace-pre"');
    const wrapped = renderCloseoutChecks(
      verdict("ENG-100"),
      { ...openedView(), wrap: { [checkKey("ENG-100", 3, "unit")]: true } },
      null,
    );
    expect(wrapped).toContain('class="out whitespace-pre-wrap break-all"');
    expect(wrapped).toContain(
      'data-action="wrap-output" data-item="ENG-100" data-attempt="3" data-check="unit" aria-pressed="true"',
    );
  });

  test("a finished check links its full log for that attempt's head and says when output was cut", () => {
    const entry = verdict("ENG-100");
    const attempt = entry.attempts![1]!;
    const unit = attempt.checks.find((check) => check.id === "unit")!;
    unit.logPath = "logs/p/6ae7f93/unit/2.log";
    unit.truncated = true;
    const html = renderCloseoutChecks(
      entry,
      { ...openedView(), attempt: { "ENG-100": 2 } },
      "http://127.0.0.1:8787",
    );
    expect(html).toContain(
      'href="http://127.0.0.1:8787/api/closeout-artifact?item=ENG-100&amp;check=unit&amp;kind=log&amp;head=6ae7f93&amp;policy=" download="unit-2.log">Full log</a>',
    );
    expect(html).toContain("Output was cut at the size limit.");
    expect(html).not.toContain('data-action="download-output"');
    unit.state = "running";
    unit.active = true;
    const running = renderCloseoutChecks(
      entry,
      { ...openedView(), attempt: { "ENG-100": 2 } },
      null,
    );
    expect(running).toContain("The full log is available once the check finishes.");
    expect(running).not.toContain("/api/closeout-artifact");
  });

  test("a check held for an unavailable runner shows why it is waiting", () => {
    const entry = verdict("ENG-100");
    const attempt = entry.attempts!.at(-1)!;
    attempt.decision = "running";
    const install = attempt.checks[0]!;
    install.state = "running";
    install.stdout = "";
    install.stderr = "";
    install.detail = "Waiting: runner goldbox is paused. Resume it on the Runners page.";
    const html = renderCloseoutChecks(
      entry,
      { ...openedView(), open: { [checkKey("ENG-100", attempt.number, install.id)]: true } },
      null,
    );
    expect(html).toContain(`<h3>${install.id} is waiting</h3>`);
    expect(html).toContain(
      "<p>Waiting: runner goldbox is paused. Resume it on the Runners page.</p>",
    );
    expect(html).not.toContain("Waiting for output.");
  });

  test("a run without Closeout says Closeout hasn't run yet", () => {
    const snapshot = fullStatusFixture();
    snapshot.verdicts = snapshot.verdicts.filter((entry) => entry.itemId !== "ENG-100");
    const html = runPage(snapshot);
    expect(html).toContain("Closeout hasn't run yet.");
    expect(html).not.toContain('data-action="toggle-check"');
    expect(runPage()).not.toContain("Closeout hasn't run yet.");
  });

  test("copied links round-trip the attempt and check id", () => {
    expect(checkHash(2, "lint/web a")).toBe("#check=2/lint%2Fweb%20a");
    expect(parseCheckHash(checkHash(2, "lint/web a"))).toEqual({
      attempt: 2,
      checkId: "lint/web a",
    });
    expect(parseCheckHash("#/runs/x")).toBeNull();
    expect(parseCheckHash("#check=1/%E0%A4%A")).toBeNull();
  });
});

test("accepted output describes the actual delivery state instead of assuming a merge queue", () => {
  const entry = verdict("ENG-101");
  const pr = { number: 479, url: "https://github.com/acme/platform/pull/479" };
  const queued = renderCloseoutChecks(entry, openedView(), null, pr, "merge_queue");
  expect(queued).toContain("is waiting to merge");
  const merged = renderCloseoutChecks(entry, openedView(), null, pr, "merged");
  expect(merged).toContain("This change has merged");
  expect(merged).not.toContain("is waiting to merge");
});

test("an accepted attempt folds its passing checks into one row until it is opened", () => {
  const entry = verdict("ENG-101");
  const folded = renderCloseoutChecks(entry, openedView(), null);
  expect(folded).toContain('data-item="checks:ENG-101:1"');
  expect(folded).toContain("<b>3 checks</b>");
  expect(folded).not.toContain('class="check-list"');
  const view = openedView();
  view.open[`section\n${checkListKey("ENG-101", 1)}`] = true;
  expect(renderCloseoutChecks(entry, view, null)).toContain('class="check-list"');
});

describe("independent review measurements", () => {
  const listOpen = (): CloseoutView => ({
    ...openedView(),
    open: { [`section\n${checkListKey("ENG-101", 1)}`]: true },
  });

  function measured() {
    const entry = verdict("ENG-101");
    const review = entry.checks.find((check) => check.kind === "review")!;
    review.elapsedMs = 192_000;
    review.tokens = 52_300;
    return entry;
  }

  test("desktop: the review row shows how long it took and the tokens it used", () => {
    const html = renderCloseoutChecks(measured(), listOpen(), null);
    expect(html).toContain('<span class="check-meta">3m 12s · 52.3k tokens</span>');
  });

  test("390 px: the review measurements wrap under the check name", () => {
    const html = renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        themedMarkup(renderCloseoutChecks(measured(), listOpen(), null)),
      ),
    );
    expect(html).toContain("3m 12s · 52.3k tokens");
    expect(css).toMatch(
      /@media \(max-width: 900px\) \{[^@]*\.check-row \.check-meta \{[^}]*white-space: normal;/,
    );
    expect(html).not.toMatch(/(?:^|[\s"])(?:min-)?w-\[\d/);
  });

  test("a measured review survives the item detail contract", () => {
    const snapshot = fullStatusFixture();
    snapshot.verdicts = [measured()];
    const parsed = parseIssueDetailResponse(
      JSON.parse(JSON.stringify(issueResource(snapshot, "ENG-101"))),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const review = parsed.response.verdicts[0]!.checks.find((check) => check.kind === "review");
    expect(review?.tokens).toBe(52_300);
  });
});

test("running check logs refresh with each detail snapshot while finished logs stay cached", () => {
  expect(checkLogRevision("running", "first")).not.toBe(checkLogRevision("running", "second"));
  expect(checkLogRevision("running", "first")).toBe(checkLogRevision("running", "first"));
  expect(checkLogRevision("passed", "first")).toBe(checkLogRevision("passed", "second"));
});
