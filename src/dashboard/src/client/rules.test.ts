import {
  openedView,
  FIXTURE_PROBE_SHA,
  fullStatusFixture,
  issueResource,
  pageData,
  withRuleResults,
  withRulecheckFindings,
} from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import { parseIssueDetailResponse } from "../contract";
import recorded from "../../test/recorded-rulecheck.json";
import { rulecheckCheck } from "../rulecheck-report";
import { type CloseoutView } from "./closeout";
import { render } from "./render";
import { ruleResult } from "./rules";

function page(closeout: CloseoutView = openedView(), full = withRuleResults(fullStatusFixture())) {
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout,
    ...pageData(full, { view: "issues", id: "ENG-100" }),
  }).content;
}

/** The HTML of one rule row, from its opening tag to the next row. */
function row(html: string, id: string): string {
  const start = html.indexOf(`<div class="check-row rule-row" id="check-3-${id}">`);
  expect(start).toBeGreaterThan(-1);
  const next = html.indexOf('<div class="check-row', start + 1);
  return html.slice(start, next < 0 ? undefined : next);
}

describe("repository rules on the run page", () => {
  test("the item detail carries rule rows through the contract", () => {
    const detail = issueResource(withRuleResults(fullStatusFixture()), "ENG-100");
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(detail)));
    if (!parsed.ok) throw new Error(parsed.error);
    const attempt = parsed.response.verdicts[0]!.attempts!.at(-1)!;
    expect(attempt.checks.filter((check) => check.kind === "rule").map(ruleResult)).toEqual([
      { label: "Passed", tone: "passed" },
      { label: "Failed", tone: "failed" },
      { label: "Waiting for approval", tone: "warn" },
      { label: "Approved", tone: "passed" },
      { label: "Bypassed", tone: "warn" },
    ]);
    expect(attempt.skippedRules).toEqual(["runner-protocol-docs", "settings-copy"]);
    expect(attempt.checks[0]?.probeSha256).toBe(FIXTURE_PROBE_SHA);
  });

  test("rules have their own section, apart from the command checks and the review", () => {
    const html = page();
    const closeout = html.slice(
      html.indexOf('aria-label="Closeout"'),
      html.indexOf('class="closeout-section rules-section"'),
    );
    const checks = closeout.split('<div class="closeout-chips"')[1]?.split("</div>")[0] ?? "";
    expect(checks).toContain('data-check="unit"');
    expect(checks).not.toContain("rule-row");
    expect(checks).not.toContain('data-check="api-contract"');
    const rules = html.slice(html.indexOf('class="closeout-section rules-section"'));
    expect(rules).toContain("Repository rules");
    expect(rules).toContain("1 of 5 passed");
    expect(rules).not.toContain('data-check="unit"');
  });

  test("each row shows the rule id, probe hash, exit code, duration and result", () => {
    const passed = row(page(), "migrations-append-only");
    expect(passed).toContain("migrations-append-only");
    expect(passed).toContain("probe 3f9a1c27e4b0");
    expect(passed).toContain("exit 0 · 0.6s");
    expect(passed).toContain("Passed");
    // A passing row starts closed.
    expect(passed).toContain('aria-expanded="false"');
  });

  test("a probe failure opens its output", () => {
    const failed = row(page(), "restart-and-ask-from-loop");
    expect(failed).toContain('aria-expanded="true"');
    expect(failed).toContain("exit 1 · 1.3s");
    expect(failed).toContain("applies blocking_question outside src/loop");
    expect(failed).toContain("P1 finding");
  });

  test("a rule waiting for approval has Approve and Send back with a reason", () => {
    const waiting = row(page(), "api-contract");
    expect(waiting).toContain("Waiting for approval");
    expect(waiting).toContain('data-link-ask="q-rule-100" data-rule="api-contract"');
    expect(waiting).toContain('<textarea id="rule-reason-q-rule-100-api-contract" name="reason"');
    expect(waiting).toContain('value="approve"');
    expect(waiting).toContain(">Approve</button>");
    expect(waiting).toContain('value="changes"');
    expect(waiting).toContain(">Send back</button>");
    expect(waiting).toContain("91fd0c4");
  });

  test("an approval and a bypass show who, why and the commit they cover", () => {
    const html = page();
    const approved = row(html, "runner-protocol-strict");
    expect(approved).toContain("Approved by <b>Ada Lovelace</b> for commit");
    expect(approved).toContain("91fd0c4");
    expect(approved).toContain("Runners on the last release ignore this event");
    const bypassed = row(html, "closeout-policy-digest");
    expect(bypassed).toContain("Bypassed by <b>Grace Hopper</b> for commit");
    expect(bypassed).toContain("The policy digest changes on purpose in this commit.");
    expect(bypassed).not.toContain("<form");
    // A decided rule starts closed; its decision stays in view.
    expect(approved).toContain('aria-expanded="false"');
    expect(bypassed).toContain('aria-expanded="false"');
  });

  test("rules whose paths matched nothing are listed by name", () => {
    expect(page()).toContain(
      'Not run, no changed path matches:</span> <span class="mono">runner-protocol-docs</span>, <span class="mono">settings-copy</span>',
    );
  });

  test("an earlier attempt without rules has no rules section", () => {
    const closeout = openedView();
    closeout.attempt["ENG-100"] = 1;
    expect(page(closeout)).not.toContain("Repository rules");
  });

  test("a rulecheck result shows its counts, each finding and the policy it ran", () => {
    const html = page(openedView(), withRulecheckFindings(withRuleResults(fullStatusFixture())));
    const rules = row(html, "rules");
    expect(rules).toContain("4 rules · 2 pass · 2 fail · exit 1 · 2.4s");
    expect(rules).toContain('<span class="tag failed">Failed</span>');
    for (const [id, path] of [
      ["tests/no-fixed-sleep", "test/ci-recheck.test.ts:220:15"],
      ["imports/module-index", "src/merge/lane.ts:12:15"],
    ])
      expect(rules).toContain(
        `<span class="tag failed">FAIL</span><span class="mono">${id}</span><span class="mono muted">${path}</span>`,
      );
    expect(rules).toContain("Import another module only through its index.ts.");
    expect(rules).toMatch(
      /policy <span class="mono"[^>]*>sha256:4929…d247<\/span> · rulecheck 0\.2\.1 · from main/,
    );
  });

  test("a rule without a rulecheck result keeps the plain row", () => {
    const failed = row(page(), "restart-and-ask-from-loop");
    expect(failed).not.toContain("rulecheck-findings");
    expect(failed).not.toContain("from main");
  });
});

test.each(["shadow", "enforce"] as const)(
  "a recorded Rulecheck report shows both findings in %s mode",
  (mode) => {
    const check = rulecheckCheck({ ...recorded.rulecheck, mode, outcome: "findings" });
    const full = fullStatusFixture();
    const verdict = full.verdicts.find((entry) => entry.itemId === "ENG-100")!;
    verdict.attempts!.at(-1)!.checks.push(check);
    const html = page(openedView({ [`ENG-100\n3\n${check.id}`]: true }), full);
    expect(html).toContain(`Rulecheck · 2 findings (${mode})`);
    const panel = html.split('id="check-3-paws_rulecheck-out"')[1]?.split("</section>")[0];
    const rows = panel?.match(/<li>.*?<\/li>/g);
    expect(rows).toHaveLength(2);
    for (const [index, path] of [
      "test/checks-finish.test.ts:6",
      "test/runner-wake.test.ts:4",
    ].entries()) {
      expect(rows?.[index]).toContain("tests/no-fixed-sleep");
      expect(rows?.[index]).toContain(path);
      expect(rows?.[index]).toContain(
        "Wait for a completion signal (a promise, a fake&#39;s recorded call, or waitFor from test/wait-for.ts), never a fixed sleep.",
      );
    }
  },
);
