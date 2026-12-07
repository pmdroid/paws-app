import { checkLogRevision } from "./closeout";
import { tickCloseoutTimes } from "./closeout-activity";
import { Window } from "happy-dom";
import {
  openedView,
  fullStatusFixture,
  issueResource,
  pageData,
  type FullStatus,
} from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseIssueDetailResponse, type StatusCheck, type StatusCheckWait } from "../contract";
import {
  checkHash,
  checkKey,
  parseCheckHash,
  renderCloseoutChecks,
  testSelectionText,
  type CloseoutView,
} from "./closeout";
import { render } from "./render";
import { themedMarkup } from "./theme";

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
    expect(earlier).toContain('aria-label="Attempt 1, failed"');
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
    expect(html).toContain("<span>Round 1</span>");
    expect(html).toContain("<span>Round 2</span>");
    expect(html).toContain(
      'data-attempt="3" aria-pressed="true" aria-label="Attempt 1, exhausted"',
    );
  });

  test("failed checks start open and passed checks open individually", () => {
    const failed = renderCloseoutChecks(verdict("ENG-100"), openedView(), null);
    expect(failed).toContain('data-check="unit" aria-expanded="true"');
    expect(failed).toContain('data-check="typecheck" aria-expanded="false"');
    expect(failed).not.toContain("Expand all");
    const passed = renderCloseoutChecks(verdict("ENG-101"), openedView(), null);
    expect(passed).not.toContain('aria-expanded="true"');
    expect(passed).toContain('data-action="toggle-check"');
    const view: CloseoutView = openedView();
    for (const id of ["typecheck", "unit"]) view.open[checkKey("ENG-100", 3, id)] = true;
    const all = renderCloseoutChecks(verdict("ENG-100"), view, null);
    expect(all).toContain('id="check-3-typecheck-out"');
    expect(all).not.toContain('aria-expanded="false"');
  });

  test("pending and running checks have separate default disclosure states", () => {
    const entry = verdict("ENG-101");
    entry.checks[0] = { ...entry.checks[0]!, state: "pending" };
    entry.checks[1] = { ...entry.checks[1]!, state: "running", active: true };
    const html = renderCloseoutChecks(entry, openedView(), null);
    expect(html).toContain('data-check="typecheck" aria-expanded="true"');
    expect(html).toContain('data-check="unit" aria-expanded="false"');
    expect(html).toContain('<p class="issue-meta">Pending</p>');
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
    const view = openedView({ [checkKey(entry.itemId, attempt.number, unit.id)]: true });
    view.attempt[entry.itemId] = attempt.number;
    const running = renderCloseoutChecks(entry, view, null);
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
    expect(html).toContain(
      '<p class="closeout-check-reason">Waiting: runner goldbox is paused. Resume it on the Runners page.</p>',
    );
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

test("an empty review log uses a collapsed disclosure and no terminal output block", () => {
  const view = openedView({ [checkKey("ENG-101", 1, "adversarial-review")]: true });
  const html = renderCloseoutChecks(verdict("ENG-101"), view, null);
  expect(html).toContain(
    '<details class="closeout-log" id="check-1-adversarial-review-log"><summary>Logs · No output.</summary>',
  );
  expect(html).not.toContain('<pre class="out');
});

describe("independent review measurements", () => {
  const listOpen = () => openedView({ [checkKey("ENG-101", 1, "adversarial-review")]: true });

  function measured() {
    const entry = verdict("ENG-101");
    const review = entry.checks.find((check) => check.kind === "review")!;
    review.elapsedMs = 192_000;
    review.tokens = 52_300;
    return entry;
  }

  test("desktop: the review row shows how long it took and the tokens it used", () => {
    const html = renderCloseoutChecks(measured(), listOpen(), null);
    expect(html).toContain('<span class="issue-meta">3m 12s · 52.3k tokens</span>');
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

describe("live Closeout details", () => {
  const snapshot = Date.parse("2026-12-03T16:27:00Z");
  const ago = (seconds: number) => new Date(snapshot - seconds * 1000).toISOString();
  const runUrl = "https://github.com/acme/app/actions/runs/47381783526";
  const check: StatusCheck = {
    id: "test",
    kind: "command",
    state: "running",
    command: "bun test",
    detail: null,
    runner: "runner-east",
    elapsedMs: 120_000,
    lastActivityAt: ago(40),
    lastAction: "Bash",
  };

  function show(overrides: Partial<StatusCheck> = {}, view = openedView()) {
    const row = {
      ...verdict("ENG-101"),
      attempts: undefined,
      checks: [{ ...check, ...overrides }],
    };
    const { document } = new Window();
    document.body.innerHTML = renderCloseoutChecks(row, view, null, snapshot, snapshot);
    return document.body as unknown as HTMLElement;
  }

  test("a collapsed command shows its runner and clocks, which tick into the quiet state", () => {
    const body = show();
    expect(body.textContent).toContain("runner-east · 2m · active 40 s ago");
    expect(body.textContent).not.toContain("last: Bash");
    tickCloseoutTimes(body, snapshot + 1000);
    expect(body.textContent).toContain("2m 1s · active 41 s ago");
    tickCloseoutTimes(body, snapshot + 560_000);
    expect(body.querySelector(".closeout-quiet")?.textContent).toBe("quiet for 10 min");
    expect(show({ lastActivityAt: ago(660) }).querySelector(".closeout-quiet")?.textContent).toBe(
      "quiet for 11 min",
    );
  });

  test("a running test shows the file count, output age and last eight lines", () => {
    const lines = Array.from({ length: 10 }, (_, index) => `Test file ${index + 1}`);
    const liveTail = `${lines.join("\n")}\n`;
    const fields = { liveTail, liveAt: snapshot - 3000, selectedFileCount: 716 };
    const body = show(fields);
    expect(body.querySelector(".closeout-live-check .issue-meta")?.textContent).toContain(
      "716 files · updated 3 s ago",
    );
    expect(body.querySelector(".check-terminal pre.out")?.textContent).toBe(
      `${lines.slice(-8).join("\n")}\n`,
    );
    const toggle = body.querySelector('[data-action="toggle-live-tail"]');
    expect(toggle?.textContent).toBe("Show more");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    tickCloseoutTimes(body, snapshot + 1000);
    expect(body.textContent).toContain("updated 4 s ago");

    const expanded = show(fields, {
      ...openedView(),
      expandedTail: { [checkKey("ENG-101", 1, "test")]: true },
    });
    expect(expanded.querySelector(".check-terminal pre.out")?.textContent).toBe(liveTail);
    expect(expanded.querySelector('[aria-expanded="true"]')?.textContent).toBe("Show less");
  });

  test("a running test without a tail shows only its existing activity line", () => {
    const body = show({ liveAt: snapshot - 3000, selectedFileCount: 716 });
    expect(body.querySelector(".closeout-live-check .issue-meta")?.textContent).toBe(
      "runner-east · 2m · active 40 s ago",
    );
    expect(body.querySelector(".check-terminal")).toBeNull();
    expect(body.querySelector('[data-action="toggle-live-tail"]')).toBeNull();
  });

  test("a live tail renders script markup as text", () => {
    const liveTail = '<script>alert("test")</script>';
    const body = show({ liveTail });
    expect(body.querySelector(".check-terminal pre.out")?.textContent).toBe(liveTail);
    expect(body.querySelector("script")).toBeNull();
    expect(body.querySelector('[data-action="toggle-live-tail"]')).toBeNull();
  });

  test("only a live review shows its last tool", () => {
    expect(show({ kind: "review" }).textContent).toContain("last: Bash");
    expect(show({ kind: "review", state: "passed" }).textContent).not.toContain("last: Bash");
  });

  test.each<[StatusCheckWait, string]>([
    [{ kind: "slot" }, "waiting for a free runner slot"],
    [
      { kind: "usage_limit", agent: "codex", resetsAt: "2026-12-03T16:39:00Z" },
      "waiting: Codex usage limit until Thu 16:39 UTC",
    ],
    [{ kind: "usage_limit", agent: "codex", resetsAt: null }, "waiting: Codex usage limit"],
    [{ kind: "sign_in", agent: "codex" }, "waiting: Codex not signed in on its runner"],
    [
      { kind: "ci", check: "test", head: "abcdef123", runUrl: null, since: ago(720) },
      "waiting for GitHub CI to start · 12 min",
    ],
    [
      { kind: "ci", check: "test", head: "abcdef123", runUrl, since: ago(720) },
      "waiting for GitHub CI to finish test on abcdef1 · 12 min · run #47381783526",
    ],
  ])("pending wait %j replaces elapsed time", (waiting, label) => {
    const body = show({ state: "pending", waiting });
    expect(body.textContent).toContain(label);
    expect(body.querySelector('[data-closeout-clock="elapsed"]')).toBeNull();
    if (waiting.kind === "ci" && waiting.runUrl)
      expect(body.querySelector("a")?.getAttribute("href")).toBe(runUrl);
  });
});
