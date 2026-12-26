import { openedView, fullStatusFixture, issueResource, type FullStatus } from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  parseIssueDetailResponse,
  type IssueDetailResponse,
  type StatusReview,
  type StatusReviewFinding,
} from "../contract";
import { type CloseoutView } from "./closeout";
import { render } from "./render";
import { earlierRoundsKey, findingIssueKey } from "./review-findings";
import { themedMarkup } from "./theme";

function finding(
  severity: StatusReviewFinding["severity"],
  location: string,
  explanation: string,
  marks: Partial<Pick<StatusReviewFinding, "preExisting" | "blocking" | "since" | "filed">> = {},
): StatusReviewFinding {
  return {
    severity,
    location,
    explanation,
    evidence: `${location} as the reviewer read it`,
    preExisting: false,
    blocking: false,
    since: null,
    ...marks,
  };
}

const REVIEW: StatusReview = {
  id: "independent-review",
  rounds: [
    {
      attempt: 1,
      baseSha: "a1c9e07",
      headSha: "6ae7f93",
      failOn: "P1",
      findings: [
        finding("P1", "src/retention/job.ts:40", "Deletes rows before the export finishes", {
          blocking: true,
        }),
        finding("P2", "src/retention/policy.ts:12", "Window is off by one day"),
      ],
      fixed: [],
    },
    {
      attempt: 2,
      baseSha: "a1c9e07",
      headSha: "91fd0c4",
      failOn: "P1",
      findings: [
        finding("P1", "src/retention/job.ts:44", "Deletes rows before the export finishes", {
          blocking: true,
          since: "open",
        }),
        finding("P2", "src/retention/legacy.ts:7", "<script>alert(1)</script> in old code", {
          preExisting: true,
          since: "new",
        }),
      ],
      fixed: [finding("P2", "src/retention/policy.ts:12", "Window is off by one day")],
    },
  ],
};

function withReviews(): IssueDetailResponse {
  const snapshot = fullStatusFixture();
  const verdict = snapshot.verdicts.find((entry) => entry.itemId === "ENG-100")!;
  verdict.reviews = [
    REVIEW,
    {
      id: "security-review",
      rounds: [
        {
          attempt: 1,
          baseSha: "a1c9e07",
          headSha: "91fd0c4",
          failOn: "P1",
          findings: [],
          fixed: [],
        },
      ],
    },
  ];
  return detailOf(snapshot);
}

function detailOf(full: FullStatus): IssueDetailResponse {
  const parsed = parseIssueDetailResponse(
    JSON.parse(JSON.stringify(issueResource(full, "ENG-100"))),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.response;
}

function page(detail: IssueDetailResponse, closeout: CloseoutView = openedView()): string {
  return render({
    route: { view: "issues", id: "ENG-100" },
    phase: "ready",
    issue: detail,
    error: null,
    engineUrl: null,
    closeout,
  }).content;
}

function findingHtml(html: string, location: string): string {
  const start = html.lastIndexOf('<li class="review-finding', html.indexOf(`>${location}</code>`));
  return html.slice(start, html.indexOf("</li>", start));
}

describe("review findings on the issue page", () => {
  test("marks the blocking P1, the pre-existing P2 and the finding fixed since the earlier round", () => {
    const html = page(withReviews());
    expect(html).toContain(">Review findings</h2>");
    expect(html).toContain("Round 2 · head 91fd0c4 · fails on P1 or worse");

    const blocking = findingHtml(html, "src/retention/job.ts:44");
    expect(blocking).toContain('class="review-finding finding-blocking"');
    expect(blocking).toContain("Blocked · threshold P1");
    expect(blocking).toContain("Still open since round 1");

    const old = findingHtml(html, "src/retention/legacy.ts:7");
    expect(old).toContain('class="review-finding finding-pre-existing"');
    expect(old).toContain("Pre-existing, does not block");
    expect(old).toContain("New in round 2");
    expect(old).not.toContain("Blocked");

    const fixed = findingHtml(html, "src/retention/policy.ts:12");
    expect(fixed).toContain('class="review-finding finding-fixed"');
    expect(fixed).toContain("Fixed since round 1");
    expect(fixed).not.toContain("Blocked");

    expect(html).not.toContain(">security-review</h3>");
  });

  test("escapes finding text, which is model output", () => {
    const html = page(withReviews());
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; in old code");
  });

  test("keeps earlier rounds behind a disclosure until it is opened", () => {
    const snapshot = withReviews();
    const closed = page(snapshot);
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain("Show earlier rounds (1)");
    expect(closed).not.toContain("src/retention/job.ts:40");

    const view = openedView();
    view.open[earlierRoundsKey("ENG-100", "independent-review")] = true;
    const open = page(snapshot, view);
    expect(open).toContain("Hide earlier rounds (1)");
    expect(open).toContain("Round 1 · head 6ae7f93 · fails on P1 or worse");
    const first = findingHtml(open, "src/retention/job.ts:40");
    expect(first).toContain("Blocked · threshold P1");
    expect(first).not.toContain("since round");
  });

  test("an item without stored reviews has no findings section", () => {
    expect(page(detailOf(fullStatusFixture()))).not.toContain("Review findings");
  });

  test("390 px: long locations and evidence wrap instead of widening the page", () => {
    const html = renderToStaticMarkup(
      createElement(Fragment, null, themedMarkup(page(withReviews()))),
    );
    expect(html).toContain("review-location");
    expect(html).not.toMatch(/class="(?:[^"]*\s)?fixed(?:\s[^"]*)?"/);
    expect(html).not.toMatch(/class="[^"]*review-finding[^"]*whitespace-nowrap/);
  });

  test("only a pre-existing finding offers to save a follow-up", () => {
    const html = page(withReviews());
    const old = findingHtml(html, "src/retention/legacy.ts:7");
    expect(old).toContain('data-action="file-finding-issue"');
    expect(old).toContain(">Save as follow-up</button>");
    expect(old).toContain('data-check="independent-review"');
    expect(old).toContain('data-location="src/retention/legacy.ts:7"');
    expect(findingHtml(html, "src/retention/job.ts:44")).not.toContain("Save as follow-up");
    expect(findingHtml(html, "src/retention/policy.ts:12")).not.toContain("Save as follow-up");
  });

  test("the finding text in the button is escaped", () => {
    const old = findingHtml(page(withReviews()), "src/retention/legacy.ts:7");
    expect(old).toContain('data-explanation="&lt;script&gt;alert(1)&lt;/script&gt; in old code"');
    expect(old).not.toContain("<script>");
  });

  test("a filed finding links its issue instead of the button", () => {
    const detail = withReviews();
    const round = detail.verdicts
      .find((entry) => entry.itemId === "ENG-100")!
      .reviews![0]!.rounds.at(-1)!;
    round.findings[1] = {
      ...round.findings[1]!,
      filed: { identifier: "PAS-123", url: "https://linear.app/kyku/issue/PAS-123" },
    };
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(detail)));
    if (!parsed.ok) throw new Error(parsed.error);
    const old = findingHtml(page(parsed.response), "src/retention/legacy.ts:7");
    expect(old).toContain(">Open PAS-123</a>");
    expect(old).toContain('href="https://linear.app/kyku/issue/PAS-123"');
    expect(old).not.toContain("Save as follow-up");
  });

  test("a saved follow-up appears at once and a failure offers a retry", () => {
    const detail = withReviews();
    const legacy = {
      location: "src/retention/legacy.ts:7",
      explanation: "<script>alert(1)</script> in old code",
    };
    const key = findingIssueKey("ENG-100", "independent-review", legacy);
    const view = openedView();
    view.filing = { [key]: { state: "filed", identifier: "PAWS-123", url: null } };
    expect(findingHtml(page(detail, view), legacy.location)).toContain("Saved as PAWS-123");
    view.filing[key] = {
      state: "filed",
      identifier: "PAWS-123",
      url: "https://paws.example/dashboard/issues/PAWS-123",
    };
    const saved = findingHtml(page(detail, view), legacy.location);
    expect(saved).toContain(">Open PAWS-123</a>");
    expect(saved).toContain('href="https://paws.example/dashboard/issues/PAWS-123"');
    expect(saved).not.toContain("Save as follow-up");

    view.filing[key] = { state: "sending" };
    expect(findingHtml(page(detail, view), legacy.location)).toContain("disabled>Saving…</button>");

    view.filing[key] = {
      state: "failed",
      error: "Paws could not save <b>this follow-up</b>",
    };
    const failed = findingHtml(page(detail, view), legacy.location);
    expect(failed).toContain(">Save as follow-up</button>");
    expect(failed).toContain(
      'role="alert">Paws could not save &lt;b&gt;this follow-up&lt;/b&gt;</span>',
    );
  });
});
