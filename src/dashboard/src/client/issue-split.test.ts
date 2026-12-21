import { expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import type { StatusQuestion, StatusSplit, StatusSplitDraft } from "../contract";
import { selectSplitDraft, splitCard, splitDecisionWord } from "./issue-split";
import { splitBranch, splitParentStatus, splitRail } from "./issue-split-progress";
import { render } from "./render";

const draft = (title: string, waitsFor: number[] = []): StatusSplitDraft => ({
  title,
  problem: `${title} is too big.`,
  evidence: "src/cache.ts has 900 changed lines.",
  change: ["decided: Move the reader into its own file.", "Update src/cache.ts."],
  hardCases: "A reader still open during the move.",
  leaveAlone: "The public cache API.",
  sizeBudget: 400,
  acceptance: [`${title} has a test.`],
  waitsFor,
});

const split = (change: Partial<StatusSplit> = {}): StatusSplit => ({
  id: "split-1",
  status: "asked",
  questionId: "q-split",
  stale: false,
  revision: 1,
  proposedAt: "2026-12-21T10:00:00.000Z",
  filedAt: null,
  closedAt: null,
  drafts: [draft("Move the reader")],
  children: [],
  ...change,
});

const question = (count: number, change: Partial<StatusQuestion> = {}): StatusQuestion => ({
  id: "q-split",
  itemId: "ENG-102",
  runId: null,
  title: "The agent proposes splitting ENG-102",
  body: "",
  context: "",
  kind: "decision",
  urgency: "blocking",
  options: [`Split into ${count} sub-issue${count === 1 ? "" : "s"}`, "Keep as one issue"],
  recommendedOption: null,
  askedAt: "2026-12-21T10:00:00.000Z",
  claimedBy: null,
  links: [{ label: "Answer in Linear", href: "https://linear.app/acme/issue/ENG-102" }],
  answerable: true,
  ...change,
});

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("one pending draft shows every section, previews nothing, and explains approval", () => {
  const html = splitCard({
    split: split(),
    identifier: "ENG-102",
    question: question(1),
    linear: true,
  });
  const words = text(html);
  expect(words).toContain("Review the proposed split");
  expect(words).toContain("Previewing the drafts creates nothing.");
  for (const label of [
    "Problem",
    "Evidence",
    "Changes",
    "Hard cases",
    "Acceptance criteria",
    "Leave alone",
    "Changed-line budget",
    "Dependencies",
  ])
    expect(words).toContain(label);
  expect(words).toContain("Under 400 changed lines");
  expect(words).toContain(
    "Approve files 1 sub-issue in Linear under ENG-102, each blocking it, and delegates each to Paws. ENG-102 stops its own work, waits for them, and is complete when every one of them merges.",
  );
  expect(html).not.toContain('data-action="split-draft"');
  expect(html).toContain('data-question-answer="q-split" data-split-feedback=""');
  expect(html).toContain('name="option" value="Split into 1 sub-issue">Approve split</button>');
  expect(html).toContain('name="option" value="Keep as one issue">Keep as one issue</button>');
  expect(html).toContain(">Send feedback</button>");
});

test("drafts that touch the same files chain, and selecting one shows it in full", () => {
  const chained = split({
    id: "split-chain",
    drafts: [draft("Move the reader"), draft("Move the writer", [0])],
  });
  const first = splitCard({
    split: chained,
    identifier: "ENG-102",
    question: question(2),
    linear: true,
  });
  expect(text(first)).toContain("They change the same files, so each waits for the one before it.");
  expect(first).toContain('data-split-id="split-chain" data-index="0" aria-pressed="true"');
  expect(first).toContain('data-split-id="split-chain" data-index="1" aria-pressed="false"');
  expect(text(first)).toContain("Move the reader is too big.");
  selectSplitDraft("split-chain", 1);
  const second = text(
    splitCard({ split: chained, identifier: "ENG-102", question: question(2), linear: true }),
  );
  expect(second).toContain("Move the writer is too big.");
  expect(second).toContain("Waits for 1. Move the reader to merge");
  selectSplitDraft("split-chain", 9);
  expect(
    text(splitCard({ split: chained, identifier: "ENG-102", question: question(2), linear: true })),
  ).toContain("Move the reader is too big.");
});

test("independent drafts run in parallel", () => {
  const words = text(
    splitCard({
      split: split({ drafts: [draft("Move the reader"), draft("Move the writer")] }),
      identifier: "ENG-102",
      question: question(2),
      linear: true,
    }),
  );
  expect(words).toContain("They can run in parallel.");
  expect(words).toContain("None; starts in parallel");
});

test("a draft shows only the sections the stored proposal holds", () => {
  const html = text(
    splitCard({
      split: split({
        drafts: [
          { title: "Move the reader", acceptance: ["It works."], waitsFor: [], other: "Notes" },
        ],
      }),
      identifier: "ENG-102",
      question: question(1),
      linear: true,
    }),
  );
  expect(html).not.toContain("Problem");
  expect(html).not.toContain("Changed-line budget");
  expect(html).toContain("Other notes Notes");
  expect(html).toContain("Acceptance criteria It works.");
});

test("with no Linear source the split cannot be approved and nothing names Linear", () => {
  const html = splitCard({
    split: split(),
    identifier: "PAWS-7",
    question: question(1, { links: [] }),
    linear: false,
  });
  expect(html).not.toContain("Approve split");
  expect(html).not.toContain("Linear");
  expect(text(html)).toContain(
    "No connected issue source can file sub-issues for this issue, so the split cannot be approved here.",
  );
  expect(html).toContain("Keep as one issue</button>");
  expect(html).toContain("Send feedback</button>");
});

test("a question answered only in the source conversation shows no form", () => {
  const html = splitCard({
    split: split(),
    identifier: "ENG-102",
    question: question(1, { answerable: false }),
    linear: true,
  });
  expect(html).not.toContain("data-question-answer");
  expect(html).toContain("Decide this split in the source conversation.");
  expect(html).toContain('href="https://linear.app/acme/issue/ENG-102"');
});

test("a stale proposal is read-only", () => {
  const html = splitCard({ split: split({ stale: true }), identifier: "ENG-102", linear: true });
  expect(html).not.toContain("data-question-answer");
  expect(text(html)).toContain("ENG-102 no longer waits for this decision");
  expect(html).toContain('data-split-status="asked-stale"');
});

test("rejected and edited proposals collapse to their outcome", () => {
  const rejected = splitCard({
    split: split({ status: "rejected" }),
    identifier: "ENG-102",
    linear: true,
  });
  expect(text(rejected)).toContain("Kept as one issue");
  expect(text(rejected)).toContain("went back to the work as one pull request");
  expect(rejected).not.toContain("issue-split-draft");
  const edited = splitCard({
    split: split({ status: "edited" }),
    identifier: "ENG-102",
    linear: true,
  });
  expect(text(edited)).toContain("Revised split requested");
  expect(text(edited)).toContain("can propose a revised split");
  expect(edited).not.toContain("data-question-answer");
});

test("automatic approval, partial filing and filed children", () => {
  const drafts = [draft("Move the reader"), draft("Move the writer")];
  const filingSplit = split({
    status: "auto",
    questionId: null,
    drafts,
    children: [{ position: 0, identifier: "ENG-201", url: null, merged: false }],
  });
  const filing = text(splitCard({ split: filingSplit, identifier: "ENG-102", linear: true }));
  expect(splitParentStatus(filingSplit)?.label).toBe("Filing sub-issues");
  expect(text(splitBranch(filingSplit))).toContain("Split approved automatically");
  expect(filing).toContain("Paws approved the split automatically");
  expect(text(splitRail({ split: filingSplit }))).toContain("1 of 2 filed so far.");
  expect(filing).toContain("Not filed yet");

  const partialSplit = split({
    status: "approved",
    drafts,
    filedAt: "2026-12-21T10:05:00.000Z",
    children: [{ position: 0, identifier: "ENG-201", url: null, merged: false }],
  });
  const partial = text(splitCard({ split: partialSplit, identifier: "ENG-102", linear: true }));
  expect(text(splitRail({ split: partialSplit }))).toContain("Only 1 of 2 sub-issues were filed.");
  expect(partial).toContain("Paws did not file this sub-issue.");

  const filed = splitCard({
    split: split({
      status: "approved",
      drafts,
      filedAt: "2026-12-21T10:05:00.000Z",
      children: [
        {
          position: 0,
          identifier: "ENG-201",
          url: "https://linear.app/acme/issue/ENG-201",
          merged: false,
          path: "/dashboard/issues/ENG-201",
          state: "running",
        },
        {
          position: 1,
          identifier: "ENG-202",
          url: "https://linear.app/acme/issue/ENG-202",
          merged: true,
        },
      ],
    }),
    identifier: "ENG-102",
    linear: true,
  });
  expect(text(filed)).toContain("Sub-issues");
  expect(filed).toMatch(/href="[^"]*\/issues\/ENG-201">/);
  expect(filed).toContain(
    'href="https://linear.app/acme/issue/ENG-202" target="_blank" rel="noopener noreferrer">',
  );
  expect(text(filed)).toContain("ENG-202 Merged Open in tracker ↗");

  const closedSplit = split({
    status: "approved",
    drafts,
    filedAt: "2026-12-21T10:05:00.000Z",
    closedAt: "2026-12-21T12:00:00.000Z",
  });
  expect(splitParentStatus(closedSplit)?.label).toBe("Done · Both sub-issues merged");
  expect(text(splitCard({ split: closedSplit, identifier: "ENG-102", linear: true }))).toContain(
    "Paws marked ENG-102 done.",
  );
});

test("feedback that reads as a decision word is caught before it is sent", () => {
  for (const word of [
    "approve",
    "Split.",
    "reject",
    "Keep as one issue",
    "split into 2 sub-issues",
  ])
    expect(splitDecisionWord(word)).toBe(true);
  expect(splitDecisionWord("Split the reader differently")).toBe(false);
});

for (const mode of ["simple", "detailed", undefined] as const) {
  test(`the issue page renders the split in place of its question (${mode ?? "legacy"} view)`, () => {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
    const detail = data.issue!;
    detail.issue.state = "awaiting_input";
    detail.questions = [question(2, { runId: null })];
    detail.split = split({ drafts: [draft("Move the reader"), draft("Move the writer", [0])] });
    const html = render({
      phase: "ready",
      error: null,
      engineUrl: null,
      ...data,
      ...(mode ? { issueViewMode: mode } : {}),
    }).content as string;
    expect(html.match(/id="issue-split"/g)).toHaveLength(1);
    expect(html).toContain('data-question-answer="q-split"');
    expect(html).not.toContain("The agent proposes splitting ENG-102</h2>");
    if (mode) expect(html).toContain('href="#issue-split"');
  });
}

test("the issue page shows a decided split with no open question", () => {
  const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
  data.issue!.split = split({ status: "rejected" });
  const html = render({
    phase: "ready",
    error: null,
    engineUrl: null,
    ...data,
    issueViewMode: "simple",
  }).content as string;
  expect(html).toContain('id="issue-split"');
  expect(html).toContain("Kept as one issue");
  expect(html).not.toContain("data-question-answer");
});
