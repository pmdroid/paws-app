import { describe, expect, test } from "bun:test";
import type { StatusCheck } from "../contract";
import {
  fullStatusFixture,
  openedView,
  pageData,
  withOpenP1,
  withRuleResults,
} from "../../test/fixtures";
import { attemptsOf, emptyCloseoutView, type CloseoutView } from "./closeout";
import { render } from "./render";

type Full = ReturnType<typeof fullStatusFixture>;

function issuePage(full: Full, id: string, closeout: CloseoutView = emptyCloseoutView()) {
  const data = pageData(full, { view: "issues", id });
  data.issue!.risk = {
    tier: "normal",
    head: "b7e21aa",
    base: "a1c9e07",
    classifiedAt: null,
    paths: [],
    securityReview: null,
  };
  return render({ phase: "ready", error: null, engineUrl: null, closeout, ...data }).content;
}

function section(html: string): string {
  const start = html.indexOf('<section id="issue-closeout"');
  return html.slice(
    start,
    html.indexOf('<section class="issue-line-section history-section', start),
  );
}

function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

describe("the issue page's Closeout section", () => {
  test("five attempts in one round share a single summary and a chip row", () => {
    const full = fullStatusFixture();
    const verdict = full.verdicts.find((entry) => entry.itemId === "ENG-101")!;
    const [accepted] = attemptsOf(verdict);
    verdict.attempts = Array.from({ length: 5 }, (_, i) => ({
      ...accepted!,
      number: i + 1,
      decision: i === 4 ? "accepted" : "rejected",
      round: 1,
    }));
    const html = section(issuePage(full, "ENG-101"));
    expect(text(html)).toContain("Accepted at b7e21aa · round 1 of 3 · attempt 5");
    expect(html.match(/data-closeout-summary/g)).toHaveLength(1);
    expect(html.match(/data-action="closeout-attempt"/g)).toHaveLength(5);
    expect(html).toContain('data-check="typecheck" aria-expanded="false"');
    expect(html).not.toContain("bun test");
    expect(text(html)).toContain("adversarial-review");
    expect(text(html)).toContain("Rules: none ran · Risk: normal");
    expect(html).not.toContain("View verification details");
    expect(html).toContain('data-action="toggle-check"');
  });

  test("the exhausted issue shows one callout and retains failure, finding and rule details", () => {
    const page = issuePage(
      withOpenP1(withRuleResults(fullStatusFixture())),
      "ENG-100",
      openedView(),
    );
    expect(page.match(/class="issue-blocking"/g)).toHaveLength(1);
    expect(page).toContain("<strong>Closeout needs a decision</strong>");
    expect(page).toContain('href="#issue-questions">Review decision</a>');
    const html = section(page);
    expect(text(html)).toContain("retention.test.ts keeps rows under legal hold");
    expect(text(html)).toContain("Rows under legal hold are deleted.");
    expect(text(html)).toContain("Rules: 5 ran · Risk: normal");
    expect(page).toContain("Waiting for approval");
    expect(html).not.toContain("data-closeout-row");
  });

  test("a running verdict names its running checks", () => {
    const full = fullStatusFixture();
    const verdict = full.verdicts.find((entry) => entry.itemId === "ENG-101")!;
    verdict.decision = "running";
    verdict.attempts = undefined;
    verdict.checks[1] = { ...verdict.checks[1]!, state: "running" } as StatusCheck;
    const html = section(issuePage(full, "ENG-101"));
    expect(text(html)).toContain("Running at");
    expect(text(html)).toContain(verdict.checks[1]!.id);
  });

  test("no verdict says Closeout hasn't run yet", () => {
    expect(text(section(issuePage(fullStatusFixture(), "ENG-102")))).toContain(
      "Closeout hasn't run yet.",
    );
  });

  test("checks and the rules and risk disclosures remain available", () => {
    const html = issuePage(withRuleResults(fullStatusFixture()), "ENG-100", openedView());
    const shown = section(html);
    expect(shown).toContain('data-action="toggle-check"');
    expect(shown).toContain(">Repository rules</h2>");
    expect(shown).toContain('id="risk-heading"');
    expect(shown).toContain('id="closeout-rules"');
    expect(shown).toContain('id="closeout-risk"');
    for (const gone of ["Review findings", "Rules", "Risk"])
      expect(html).not.toContain(`<section class="issue-fold" aria-label="${gone}"`);
  });
});
