import { expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import { shown } from "../../test/place";
import type { StatusQuestion, StatusSplit, StatusSplitDraft } from "../contract";
import { openSplitFeedback, selectSplitDraft, splitCard, splitDecisionWord } from "./issue-split";
import { splitBranch, splitRail } from "./issue-split-progress";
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
    tracker: "Linear",
  });
  const words = text(html);
  expect(words).toContain("Review the proposed split");
  expect(words).toContain("The agent proposes splitting ENG-102 into one sub-issue.");
  expect(words).not.toContain("Previewing");
  expect(html).toContain("<small>Draft 1 of 1\u3000Up to 400 changed lines</small>");
  expect(html).toContain("<h3>Move the reader</h3><p>Move the reader is too big.</p>");
  expect(html).toContain("<p>src/cache.ts has 900 changed lines.</p>");
  for (const label of ["Proposed change", "Hard cases", "Acceptance criteria", "Out of scope"])
    expect(html).toContain(`<h4>${label}</h4>`);
  expect(html).toContain(
    "<h4>Proposed change</h4><p>decided: Move the reader into its own file.</p><p>Update src/cache.ts.</p>",
  );
  expect(html).not.toContain("<h4>Problem</h4>");
  expect(html).not.toContain("Leave alone");
  expect(words).toContain(
    "Approving creates the sub-issue in Paws and assigns it to an agent. ENG-102 waits for it to merge.",
  );
  expect(html).not.toContain('data-action="split-draft"');
  expect(html).toContain('data-question-answer="q-split" data-split-feedback=""');
  expect(html).toContain('name="option" value="Split into 1 sub-issue">Approve split</button>');
  expect(html).toContain('name="option" value="Keep as one issue">Keep as one issue</button>');
  expect(html).toMatch(/data-action="split-feedback"[^>]*data-open="true">Suggest edits<\/button>/);
  expect(html).toContain('<div class="issue-split-feedback" hidden>');
  expect(html).toContain('aria-label="Proposal feedback"');
  expect(html).toContain('placeholder="What should the agent change in these drafts?"');
  expect(html).toContain('data-split-send="" disabled="">Send feedback</button>');
  expect(html).toMatch(/data-open="false">Cancel<\/button>/);
});

test("Suggest edits opens the feedback panel in place of the buttons, and Cancel closes it", () => {
  const input = {
    split: split({ id: "split-edit" }),
    identifier: "ENG-102",
    question: question(1, { id: "q-edit" }),
    tracker: "Linear",
  };
  openSplitFeedback("q-edit", true);
  const open = splitCard(input);
  expect(open).toContain('<div class="row wrap issue-split-choices" hidden>');
  expect(open).toContain('<div class="issue-split-feedback">');
  openSplitFeedback("q-edit", false);
  const closed = splitCard(input);
  expect(closed).toContain('<div class="row wrap issue-split-choices">');
  expect(closed).toContain('<div class="issue-split-feedback" hidden>');
});

test("a split that could not start says why beside the drafts", () => {
  const html = splitCard({
    split: split(),
    identifier: "ENG-102",
    question: question(1, { context: "PAWS-2 waits. Two flows fit." }),
    tracker: "Linear",
  });
  expect(text(html)).toContain("PAWS-2 waits. Two flows fit.");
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
    tracker: "Linear",
  });
  expect(text(first)).toContain(
    "The agent proposes splitting ENG-102 into two sub-issues. Both changes touch the same files, so the second waits for the first to merge.",
  );
  expect(first).toContain('data-split-id="split-chain" data-index="0" aria-pressed="true"');
  expect(first).toContain('data-split-id="split-chain" data-index="1" aria-pressed="false"');
  expect(first).toContain(
    '<code class="mono">01</code><span class="issue-split-list-title">Move the reader</span><small>First</small>',
  );
  expect(first).toContain(
    '<code class="mono">02</code><span class="issue-split-list-title">Move the writer</span><small>After 01</small>',
  );
  expect(first).toContain(
    "<small>Draft 1 of 2\u3000Runs first\u3000Up to 400 changed lines</small>",
  );
  expect(text(first)).toContain("Move the reader is too big.");
  expect(text(first)).not.toContain("Split approved");
  expect(text(first)).not.toContain("Paws is filing");
  expect(text(first)).toContain(
    "Approving creates both sub-issues in Paws and assigns them to agents. ENG-102 waits for both to merge.",
  );
  selectSplitDraft("split-chain", 1);
  const second = splitCard({
    split: chained,
    identifier: "ENG-102",
    question: question(2),
    tracker: "Linear",
  });
  expect(text(second)).toContain("Move the writer is too big.");
  expect(second).toContain(
    "<small>Draft 2 of 2\u3000Depends on the first issue\u3000Up to 400 changed lines</small>",
  );
  selectSplitDraft("split-chain", 9);
  expect(
    text(
      splitCard({
        split: chained,
        identifier: "ENG-102",
        question: question(2),
        tracker: "Linear",
      }),
    ),
  ).toContain("Move the reader is too big.");
});

test("longer chains and multiple dependencies name every earlier draft", () => {
  selectSplitDraft("split-three", 2);
  const html = splitCard({
    split: split({
      id: "split-three",
      drafts: [draft("Move the reader"), draft("Move the writer", [0]), draft("Move both", [0, 1])],
    }),
    identifier: "ENG-102",
    question: question(3),
    tracker: "Linear",
  });
  expect(text(html)).toContain(
    "into three sub-issues. The changes touch the same files, so each waits for the one before it to merge.",
  );
  expect(html).toContain("<small>After 01, 02</small>");
  expect(html).toContain("Depends on the first and second issues");
  expect(text(html)).toContain(
    "Approving creates all three sub-issues in Paws and assigns them to agents. ENG-102 waits for all of them to merge.",
  );
});

test("independent drafts run in parallel", () => {
  const html = splitCard({
    split: split({ drafts: [draft("Move the reader"), draft("Move the writer")] }),
    identifier: "ENG-102",
    question: question(2),
    tracker: "Linear",
  });
  expect(text(html)).toContain("Both changes can run in parallel.");
  expect(html).toContain("<small>Parallel</small>");
  expect(html).toContain("Runs in parallel");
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
      tracker: "Linear",
    }),
  );
  expect(html).not.toContain("Proposed change");
  expect(html).not.toContain("changed lines");
  expect(html).toContain("Other notes Notes");
  expect(html).toContain("Acceptance criteria It works.");
});

test("native work can be approved without a Linear source and nothing names Linear", () => {
  const html = splitCard({
    split: split(),
    identifier: "PAWS-7",
    question: question(1, { links: [] }),
    tracker: null,
  });
  expect(html).toContain('name="option" value="Split into 1 sub-issue"');
  expect(html).toContain("Approve split</button>");
  expect(html).not.toContain("Linear");
  expect(text(html)).toContain(
    "Approving creates the sub-issue in Paws and assigns it to an agent. PAWS-7 waits for it to merge.",
  );
  expect(html).toContain("Keep as one issue</button>");
  expect(html).toContain("Send feedback</button>");
});

test("a question that offers no split cannot approve one", () => {
  const html = splitCard({
    split: split(),
    identifier: "ENG-102",
    question: question(1, { links: [], options: ["Keep as one issue"] }),
    tracker: null,
  });
  expect(html).not.toContain("Approve split");
  expect(text(html)).toContain("This split cannot be approved here.");
  expect(html).toContain("Keep as one issue</button>");
});

test("a question answered only in the source conversation shows no form", () => {
  const html = splitCard({
    split: split(),
    identifier: "ENG-102",
    question: question(1, { answerable: false }),
    tracker: "Linear",
  });
  expect(html).not.toContain("data-question-answer");
  expect(html).toContain("Decide this split in the source conversation.");
  expect(html).toContain('href="https://linear.app/acme/issue/ENG-102"');
});

test("a stale proposal is read-only", () => {
  const html = splitCard({
    split: split({ stale: true }),
    identifier: "ENG-102",
    tracker: "Linear",
  });
  expect(html).not.toContain("data-question-answer");
  expect(text(html)).toContain("ENG-102 no longer waits for this decision");
  expect(html).toContain('data-split-status="asked-stale"');
});

test("a rejected proposal keeps its drafts read-only, and sent feedback collapses", () => {
  const rejected = splitCard({
    split: split({
      status: "rejected",
      drafts: [draft("Move the reader"), draft("Move the writer", [0])],
    }),
    identifier: "ENG-102",
    tracker: "Linear",
  });
  expect(text(rejected)).toContain("Keeping ENG-102 as one issue");
  expect(text(rejected)).toContain(
    "No sub-issues were created. The agent is continuing the work in the original issue.",
  );
  expect(rejected).toContain('class="issue-split-list"');
  expect(rejected).toContain("issue-split-draft");
  expect(rejected).not.toContain("data-question-answer");
  expect(rejected).not.toContain("Approve split");
  const edited = splitCard({
    split: split({ status: "edited" }),
    identifier: "ENG-102",
    tracker: "Linear",
  });
  expect(text(edited)).toContain("Feedback sent");
  expect(text(edited)).toContain("The agent is revising the proposal. No sub-issues were created.");
  expect(edited).not.toContain("issue-split-draft");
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
  const filing = text(splitCard({ split: filingSplit, identifier: "ENG-102", tracker: "Linear" }));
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
  const partial = text(
    splitCard({ split: partialSplit, identifier: "ENG-102", tracker: "Linear" }),
  );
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
          ...shown("agent"),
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
    tracker: "Linear",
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
  expect(
    text(splitCard({ split: closedSplit, identifier: "ENG-102", tracker: "Linear" })),
  ).toContain("Paws marked ENG-102 done.");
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
    Object.assign(detail.issue, shown("answer"));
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
    if (mode) expect(html).toContain('data-issue-jump="issue-split"');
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
  expect(html).toContain("Keeping ENG-102 as one issue");
  expect(html).not.toContain("data-question-answer");
});
