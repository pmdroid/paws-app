import { openedView, fullStatusFixture, pageData, type FullStatus } from "../../test/fixtures";
import { expect, test } from "bun:test";
import type { StatusLinkAsk, StatusQuestion, StatusSpendAsk, StatusSplit } from "../contract";
import { parseIssueDetailResponse } from "../contract";
import { dismissClosedQuestion, issueQuestions, uniqueQuestions } from "./issue-questions";
import { clearAllTextDrafts } from "./draft-store";
import { splitCard } from "./issue-split";
import {
  keepGoingLabel,
  linkAskLocked,
  setLinkAskDraft,
  setLinkAskStatus,
  spendLimits,
} from "./link-ask";
import {
  resetQuestionAnswerStateForTest,
  setQuestionAnswerDraft,
  setQuestionAnswerStatus,
  setQuestionChoice,
} from "./question-answer";
import { render, type RenderModel } from "./render";

const ISSUE = { view: "issues", id: "ENG-103" } as const;

function page(snapshot: FullStatus, mode?: RenderModel["issueViewMode"]): string {
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout: openedView(),
    ...(mode ? { issueViewMode: mode } : {}),
    ...pageData(snapshot, ISSUE),
  }).content;
}

function withQuestion(patch: Partial<StatusQuestion> & { id: string }): FullStatus {
  const snapshot = fullStatusFixture();
  const base = snapshot.questions[0]!;
  snapshot.questions = [{ ...base, runId: null, options: [], recommendedOption: null, ...patch }];
  return snapshot;
}

function spendAsk(id: string, spend: StatusSpendAsk, extra: Partial<StatusLinkAsk> = {}) {
  return withQuestion({
    id,
    title: "This item reached its agent spend budget.",
    body: "",
    context: "",
    linkAsk: {
      kind: "spend",
      head: "",
      title: "This item reached its agent spend budget.",
      detail: "",
      link: "",
      spend,
      ...extra,
    },
  });
}

const SPEND = { spentUsd: 61.5, budgetUsd: 60, stepUsd: 60, runs: 2, split: true } as const;

function limits(html: string): string[] {
  return [
    ...html.matchAll(
      /<div class="issue-limit" data-limit="([a-z]+)"( data-reached="")?>(?:<span data-issue-glyph="awaiting_input"><\/span>)?<span>([^<]+)<\/span><span class="issue-limit-value">([^<]+)<\/span>/g,
    ),
  ].map(([, limit, reached, label, value]) => `${reached ? "!" : ""}${limit}:${label}:${value}`);
}

function buttons(html: string): string[] {
  return [
    ...html.matchAll(
      /<button class="btn( primary)?" type="submit" name="decision" value="([a-z]+)"[^>]*>([^<]+)</g,
    ),
  ].map(([, primary, value, label]) => `${primary ? "*" : ""}${value}:${label}`);
}

test("spend only: Keep going raises only the spend budget, and the turn limit is not shown", () => {
  const html = page(spendAsk("Q-S1", { ...SPEND }));
  expect(spendLimits({ ...SPEND })).toBe("spend");
  expect(html).toContain('data-limits="spend"');
  expect(html).toContain('<h2 id="link-ask-Q-S1">The agent used its $60 budget</h2>');
  expect(html).toContain('id="link-ask-kind-Q-S1">Agent spend budget</span>');
  expect(limits(html)).toEqual(["!spend:Agent spend:$61.50 of $60"]);
  expect(html).not.toContain('data-limit="turns"');
  expect(html).toContain(
    "Paws paused before the next turn. Adding $60 raises the limit to $120 for this issue.",
  );
  expect(html).not.toContain("turn limit");
  expect(buttons(html)).toEqual([
    "*continue:Keep going (+$60)",
    "split:Split the issue",
    "stop:Stop",
  ]);
});

test("turn limit only: Keep going adds turns and leaves the spend budget alone", () => {
  const spend = {
    ...SPEND,
    spentUsd: 12.25,
    underBudget: true,
    turns: { count: 40, limit: 40, step: 10 },
  };
  const html = page(spendAsk("Q-S2", spend));
  expect(spendLimits(spend)).toBe("turns");
  expect(html).toContain('<h2 id="link-ask-Q-S2">All 40 agent turns used</h2>');
  expect(limits(html)).toEqual(["!turns:Agent turns:40 of 40", "spend:Agent spend:$12.25 of $60"]);
  expect(html).toContain(
    "Paws paused before starting another turn. Adding 10 turns raises the limit to 50 and keeps the $60 spend cap.",
  );
  expect(html).not.toContain("$60 to $120");
  expect(keepGoingLabel(spend)).toBe("Keep going (+10 turns)");
  expect(buttons(html)[0]).toBe("*continue:Keep going (+10 turns)");
});

test("both limits: Keep going raises the spend budget and the turn limit", () => {
  const spend = { ...SPEND, turns: { count: 41, limit: 40, step: 1 } };
  const html = page(spendAsk("Q-S3", spend));
  expect(spendLimits(spend)).toBe("both");
  expect(html).toContain("Agent turn limit and spend budget");
  expect(html).toContain('<h2 id="link-ask-Q-S3">Both limits have been reached</h2>');
  expect(html).toContain(
    "Paws needs permission to start another turn. Continuing raises the limits for this issue to 41 turns and $120.",
  );
  expect(limits(html)).toEqual(["!turns:Agent turns:41 of 40", "!spend:Agent spend:$61.50 of $60"]);
  expect(buttons(html)[0]).toBe("*continue:Keep going (+1 turn, +$60)");
});

test("a spend ask without a split option shows no Split, and only the decisions the server takes", () => {
  const noSplit = page(spendAsk("Q-S4", { ...SPEND, split: false }));
  expect(noSplit).not.toContain('value="split"');
  expect(noSplit).not.toContain("Split the issue");
  const listed = page(spendAsk("Q-S5", { ...SPEND }, { decisions: ["continue"] }));
  expect(buttons(listed)).toEqual(["*continue:Keep going (+$60)"]);
  expect(listed).not.toContain("Stop ends the work");
});

function roundsAsk(id: string, rounds: Partial<NonNullable<StatusLinkAsk["rounds"]>>, extra = {}) {
  return withQuestion({
    id,
    title: "Review rounds ran out on 4b317d5.",
    body: "",
    context: "",
    linkAsk: {
      kind: "rounds",
      head: "4b317d5aa1",
      title: "Review rounds ran out on 4b317d5.",
      detail: "",
      link: "",
      rounds: {
        rounds: [
          { head: "1111111aaa", findings: 3 },
          { head: "4b317d5aa1", findings: 2 },
        ],
        open: [{ severity: "P1", location: "src/auth/session.ts:42", bugClass: "unchecked null" }],
        bugClass: "unchecked null",
        limit: 4,
        ...rounds,
      },
      ...extra,
    },
  });
}

test("exhausted review rounds show rounds used, the grant, and the recurring finding", () => {
  const html = page(roundsAsk("Q-R1", {}));
  expect(html).toContain('<h2 id="link-ask-Q-R1">2 review rounds failed</h2>');
  expect(limits(html)).toEqual(["!rounds:Review rounds:2 of 4"]);
  expect(html).toContain("The class of bug that keeps coming back is “unchecked null”.");
  expect(html).toContain(
    '<summary>Open findings<small class="end">1 recurring</small></summary><pre class="review-open">1. P1 src/auth/session.ts:42: unchecked null</pre>',
  );
  expect(buttons(html)).toEqual([
    "*continue:Allow 4 more rounds",
    "rethink:Rethink the approach",
    "stop:Stop",
  ]);
  const spent = page(
    roundsAsk("Q-R5", {
      rounds: [1, 2, 3, 4].map((round) => ({ head: `${round}`.repeat(10), findings: 2 })),
    }),
  );
  expect(spent).toContain('<h2 id="link-ask-Q-R5">All 4 review rounds used</h2>');
  expect(limits(spent)).toEqual(["!rounds:Review rounds:4 of 4"]);
  expect(html).not.toContain('value="split"');
});

test("a recommended split leads the rounds choices and says why; Split asks for a proposal", () => {
  const reason = "Most findings sit in two separate modules.";
  const html = page(roundsAsk("Q-R2", { split: true, recommendSplit: reason }));
  expect(html).toContain(`<p class="link-ask-recommend"><b>Recommended: split.</b> ${reason}</p>`);
  expect(buttons(html)).toEqual([
    "*split:Split the issue",
    "rethink:Rethink the approach",
    "continue:Allow 4 more rounds",
    "stop:Stop",
  ]);
  expect(html).toContain("Split the issue asks the agent for a split proposal");
  const offered = page(roundsAsk("Q-R3", { split: true }));
  expect(buttons(offered)).toEqual([
    "*continue:Allow 4 more rounds",
    "rethink:Rethink the approach",
    "split:Split the issue",
    "stop:Stop",
  ]);
});

test("rounds show only the decisions the server lists", () => {
  const html = page(roundsAsk("Q-R4", { split: true }, { decisions: ["rethink", "continue"] }));
  expect(buttons(html)).toEqual(["*continue:Allow 4 more rounds", "rethink:Rethink the approach"]);
  expect(html).not.toContain("Stop ends the work");
});

test("an agent question before the first commit has its choices, free text and no commit", () => {
  const snapshot = withQuestion({
    id: "Q-A1",
    title: "Which export format should the download use?",
    body: "The issue names CSV and JSON.",
    context: "No commit yet.",
    options: ["CSV", "JSON"],
    recommendedOption: 0,
    answerable: true,
  });
  snapshot.items.find((item) => item.id === "ENG-103")!.pr = null;
  for (const mode of [undefined, "simple", "detailed"] as const) {
    const html = page(snapshot, mode);
    expect(html).toContain('data-question-answer="Q-A1"');
    expect(html).toContain(
      '<h2 class="issue-ask-prompt" id="question-title-Q-A1">Which export format should the download use?</h2>',
    );
    expect(html).toContain(
      `<label><input type="radio" name="option-Q-A1" value="CSV"${mode ? ' checked=""' : ""}>CSV<small class="issue-ask-rec">Recommended</small></label>`,
    );
    expect(html).toContain('<input type="radio" name="option-Q-A1" value="JSON">');
    expect(html).toContain('placeholder="Add context for the agent (optional)…"></textarea>');
    expect(html).toContain(
      mode ? 'type="submit">Submit answer' : 'type="submit" disabled="">Reply and resume</button>',
    );
    expect(html).toContain("The issue names CSV and JSON.");
    expect(html).not.toContain("Commit <span");
    expect(html).toContain("Answering here also posts your answer in Linear.");
  }
});

test("inline questions keep the selected recommendation or a custom answer through refresh", () => {
  const id = "Q-inline";
  const snapshot = withQuestion({
    id,
    options: ["CSV", "JSON"],
    recommendedOption: 1,
    answerable: true,
  });
  const renderQuestion = () => page(snapshot, "detailed");
  const initial = renderQuestion();
  expect(initial).toContain('value="JSON" checked=""');
  expect(initial).toContain('<details class="issue-ask-context"><summary>Add context</summary>');
  expect(initial).toContain('type="submit">Submit answer');
  setQuestionChoice(id, "");
  expect(renderQuestion()).toContain('data-custom-answer checked=""');
  expect(renderQuestion()).toContain('type="submit" disabled="">Submit answer');
  setQuestionAnswerDraft(id, "Use YAML");
  const custom = renderQuestion();
  expect(custom).toContain('<details class="issue-ask-context" open>');
  expect(custom).toContain('placeholder="Type your answer…">Use YAML</textarea>');
  expect(custom).toContain('type="submit">Submit answer');
  setQuestionChoice(id, null);
  setQuestionAnswerDraft(id, null);
});

test("a standalone question with no Linear conversation offers no Linear answer", () => {
  const snapshot = withQuestion({ id: "Q-A2", answerable: true, links: [] });
  const item = snapshot.items.find((entry) => entry.id === "ENG-103")!;
  item.links = [];
  const html = page(snapshot);
  expect(html).toContain('data-question-answer="Q-A2"');
  const card = html.slice(
    html.indexOf('id="issue-questions"'),
    html.indexOf('id="issue-visual-review"'),
  );
  expect(card).not.toContain("Linear");
});

test("several pending questions share one form with a numbered fieldset each", () => {
  const snapshot = withQuestion({
    id: "Q-M1",
    answerable: true,
    title: "Should a match be case-sensitive?",
    options: ["Match case exactly", "Ignore case"],
  });
  snapshot.questions.push({
    ...snapshot.questions[0]!,
    id: "Q-M2",
    title: "Which bucket?",
    options: [],
  });
  const html = page(snapshot, "simple");
  expect(html).toContain('data-question-group="Q-M1 Q-M2"');
  expect(html).toContain(
    '<h2 class="issue-ask-prompt" id="question-title-Q-M1">The agent has 2 questions</h2><p class="issue-ask-reason">Answer both questions to resume.</p>',
  );
  expect(html).toContain(
    '<fieldset id="question-Q-M1" data-question="Q-M1"><legend>1. Should a match be case-sensitive?</legend>',
  );
  expect(html).toContain("<legend>2. Which bucket?</legend>");
  // Invariant: A question without choices in a group gets its own answer field.
  expect(html).toContain('<textarea name="answer-Q-M2" data-question-draft="Q-M2"');
  expect(html).not.toContain('data-question-answer="Q-M1"');
  expect(html.match(/Submit answer/g)).toHaveLength(1);
  expect(html).toContain('type="submit" disabled="">Submit answer');
  setQuestionChoice("Q-M1", "Ignore case");
  setQuestionAnswerDraft("Q-M2", "uploads");
  const ready = page(snapshot, "simple");
  expect(ready).toContain('value="Ignore case" checked=""');
  expect(ready).toContain('<button class="btn primary" type="submit">Submit answer');
  setQuestionChoice("Q-M1", null);
  setQuestionAnswerDraft("Q-M2", null);
});

test("one question without choices asks for a typed answer", () => {
  const snapshot = withQuestion({
    id: "Q-F1",
    answerable: true,
    title: "Should a match be case-sensitive?",
    body: "The agent is waiting for your answer.",
  });
  const html = page(snapshot, "detailed");
  expect(html).toContain('data-question-answer="Q-F1"');
  expect(html).toContain('<p class="issue-ask-reason">The agent is waiting for your answer.</p>');
  expect(html).not.toContain("<fieldset");
  expect(html).toContain('aria-label="Your answer" placeholder="Type your answer…"');
});

test("a question listed twice is one decision", () => {
  const snapshot = withQuestion({ id: "Q-D1", answerable: true });
  snapshot.questions.push({ ...snapshot.questions[0]! });
  expect(uniqueQuestions(snapshot.questions)).toHaveLength(1);
  expect(page(snapshot).match(/data-question-answer="Q-D1"/g)).toHaveLength(1);
});

test("typed answers and notes survive a refresh", () => {
  const answer = withQuestion({ id: "Q-T1", answerable: true });
  setQuestionAnswerDraft("Q-T1", "Use 24 hours");
  expect(page(answer)).toContain(">Use 24 hours</textarea>");
  const spend = spendAsk("Q-T2", { ...SPEND });
  setLinkAskDraft("Q-T2", "Finish the tests first");
  expect(page(spend)).toContain(">Finish the tests first</textarea>");
});

test("a sent decision stays locked so it cannot be sent twice; a refusal keeps the note", () => {
  const spend = spendAsk("Q-L1", { ...SPEND });
  setLinkAskStatus("Q-L1", "Decision sent.", false, "sent");
  expect(linkAskLocked("Q-L1")).toBe(true);
  const sent = page(spend);
  expect(sent.match(/value="(continue|split|stop)" disabled=""/g)).toHaveLength(3);
  expect(sent).toContain(">Decision sent.</p>");
  const refused = spendAsk("Q-L2", { ...SPEND });
  setLinkAskDraft("Q-L2", "keep going please");
  setLinkAskStatus(
    "Q-L2",
    "Only the person who delegated this issue can decide.",
    false,
    "refused",
  );
  const html = page(refused);
  expect(html).toContain(">keep going please</textarea>");
  expect(html).toContain('value="continue" disabled=""');
  setLinkAskStatus("Q-L3", "The decision was not sent. Try again.", false, "failed");
  expect(linkAskLocked("Q-L3")).toBe(false);
});

test("a reply that arrives from Linear closes the question and keeps the unsent reply", () => {
  const asked = withQuestion({ id: "Q-X1", title: "Which bucket?", answerable: true });
  expect(page(asked)).toContain('data-question-answer="Q-X1"');
  setQuestionAnswerDraft("Q-X1", "The audit bucket");
  const answered = withQuestion({ id: "Q-X2", title: "Unrelated" });
  answered.questions = [];
  const html = page(answered);
  expect(html).not.toContain('data-question-answer="Q-X1"');
  expect(html).toContain('data-closed-question="Q-X1"');
  expect(html).toContain("answered elsewhere, such as in Linear");
  expect(html).toContain(">The audit bucket</blockquote>");
  dismissClosedQuestion("ENG-103", "Q-X1");
  expect(page(answered)).not.toContain('data-closed-question="Q-X1"');
});

test("a stale decision card with a typed note leaves a note when the head moves on", () => {
  expect(page(spendAsk("Q-X3", { ...SPEND }))).toContain('data-link-ask="Q-X3"');
  setLinkAskDraft("Q-X3", "stop after this");
  const moved = withQuestion({ id: "Q-X4" });
  moved.questions = [];
  const html = page(moved);
  expect(html).toContain('data-closed-question="Q-X3"');
  expect(html).toContain(">stop after this</blockquote>");
  dismissClosedQuestion("ENG-103", "Q-X3");
});

test("an answer sent from Paws closes quietly, and the agent's reply asks afresh", () => {
  expect(page(withQuestion({ id: "Q-P1", answerable: true }))).toContain(
    'data-question-answer="Q-P1"',
  );
  setQuestionAnswerDraft("Q-P1", "24 hours");
  setQuestionAnswerStatus("Q-P1", "Answered", true);
  const reply = withQuestion({
    id: "Q-P2",
    title: "Should the link also expire on logout?",
    answerable: true,
  });
  const html = page(reply);
  expect(html).not.toContain('data-closed-question="Q-P1"');
  expect(html).toContain('data-question-answer="Q-P2"');
  expect(html).toContain("Should the link also expire on logout?");
  expect(html).not.toContain(">24 hours</textarea>");
});

test("the detail response carries a question asked before the first commit, and turn limits", () => {
  const snapshot = fullStatusFixture();
  const detail = pageData(snapshot, ISSUE).issue!;
  const question = {
    ...detail.questions[0]!,
    linkAsk: {
      kind: "question",
      head: "",
      title: "Paws needs your answer.",
      detail: "",
      link: "",
      decisions: ["answer", "later"],
    },
  };
  const spend = {
    ...detail.questions[0]!,
    id: "Q-99",
    linkAsk: {
      kind: "spend",
      head: "",
      title: "This item reached its agent turn limit.",
      detail: "",
      link: "",
      spend: { ...SPEND, underBudget: true, turns: { count: 40, limit: 40, step: 10 } },
    },
  };
  const asked = roundsAsk("Q-98", { split: true, recommendSplit: "Two modules." }).questions[0]!;
  const rounds = { ...asked, linkAsk: { ...asked.linkAsk!, link: "https://paws.example/r" } };
  const parsed = parseIssueDetailResponse(
    JSON.parse(JSON.stringify({ ...detail, questions: [question, spend, rounds] })),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const [first, second, third] = parsed.response.questions;
  expect(first!.linkAsk).toMatchObject({ kind: "question", head: "", decisions: ["answer"] });
  expect(second!.linkAsk!.spend).toMatchObject({
    underBudget: true,
    turns: { count: 40, limit: 40, step: 10 },
  });
  expect(third!.linkAsk!.rounds).toMatchObject({ split: true, recommendSplit: "Two modules." });
});

test("both views show Issue limits once inside the Usage disclosure", () => {
  const spend = { ...SPEND, turns: { count: 20, limit: 20, step: 5 } };
  for (const mode of ["simple", "detailed"] as const) {
    const html = page(spendAsk("Q-RL1", spend), mode);
    const rail = html.slice(html.indexOf('data-issue-slot="rail"'));
    expect(rail.indexOf('<h2 id="issue-limits-heading">Issue limits</h2>')).toBeGreaterThan(-1);
    const usage = rail.slice(rail.indexOf('<details class="issue-rail-usage"'));
    expect(usage.slice(0, usage.indexOf("</details>"))).toContain("Issue limits");
    const start = html.indexOf('id="spend-budget"');
    expect(start).toBeGreaterThan(-1);
    const card = html.slice(start, html.indexOf("</section>", start));
    expect(card).not.toContain("issue-limit");
    expect(html.match(/class="issue-limits"/g)).toHaveLength(1);
  }
});

function fakeTabStorage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => (data.has(key) ? data.get(key)! : null),
    setItem: (key: string, value: string) => void data.set(key, String(value)),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  } as Storage;
}

test("recover only the matching draft", () => {
  const storage = fakeTabStorage();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage });
  try {
    const child = withQuestion({
      id: "Q-CHILD-RECOVER",
      itemId: "ENG-201",
      title: "Which reader should win?",
      answerable: true,
    }).questions[0]!;
    const split: StatusSplit = {
      id: "split-recover",
      status: "approved",
      questionId: null,
      stale: false,
      revision: 1,
      proposedAt: "2026-12-21T10:00:00.000Z",
      filedAt: "2026-12-21T10:05:00.000Z",
      closedAt: null,
      drafts: [{ title: "Move the reader", acceptance: ["It works."], waitsFor: [] }],
      children: [
        {
          position: 0,
          identifier: "ENG-201",
          url: null,
          merged: false,
          path: "/dashboard/issues/ENG-201",
          state: "awaiting_input",
          questions: [child],
        },
      ],
    };
    const parent = () => splitCard({ split, identifier: "ENG-102", linear: false });
    expect(parent()).toContain('data-question-answer="Q-CHILD-RECOVER"');
    setQuestionAnswerDraft("Q-CHILD-RECOVER", "Keep the reader's");
    resetQuestionAnswerStateForTest();
    expect(parent()).toContain("Keep the reader&#39;s</textarea>");
    expect(issueQuestions("ENG-201", [child], { linear: false })).toContain(
      "Keep the reader&#39;s</textarea>",
    );
    const other = { ...child, id: "Q-OTHER-RECOVER", itemId: "ENG-202" };
    expect(issueQuestions("ENG-202", [other], { linear: false })).not.toContain("Keep the reader");
  } finally {
    resetQuestionAnswerStateForTest();
    clearAllTextDrafts();
    if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

test("both transcripts show the singular grant, findings and history with only offered actions", () => {
  const snapshot = roundsAsk(
    "Q-RLIMIT",
    {
      limit: 1,
      rounds: [{ head: "dbcc3aa11", lines: 35, files: 1, findings: 1 }],
      open: [
        {
          severity: "P1",
          location: "src/a<b.ts:22",
          bugClass: "unclassified",
          sentence: "Keep <fn> callable.",
        },
      ],
      bugClass: null,
    },
    { decisions: ["rethink", "continue"], link: "https://paws.example/r" },
  );
  const parsed = parseIssueDetailResponse(
    JSON.parse(JSON.stringify(pageData(snapshot, ISSUE).issue)),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const rounds = parsed.response.questions[0]!.linkAsk!.rounds!;
  expect(rounds.rounds[0]).toMatchObject({ lines: 35, files: 1 });
  expect(rounds.open[0]).toMatchObject({ sentence: "Keep <fn> callable." });
  for (const mode of ["simple", "detailed"] as const) {
    const html = page(snapshot, mode);
    expect(html).toContain("How should I continue?");
    expect(html).toContain("Allow 1 more round</button>");
    expect(html).toContain("1 open finding<");
    expect(html).toContain("1 review round<");
    expect(html).toContain('data-review-dialog="rounds"');
    expect(html).toContain("35 lines across 1 file · 1 finding");
    expect(html).toContain('data-priority="P1"');
    expect(html).toContain("<p>Keep &lt;fn&gt; callable.</p>");
    expect(html).toContain("src/a&lt;b.ts:22");
    expect(html).not.toContain("unclassified");
    expect(html).toContain('data-review-choose="rethink"');
    expect(html).not.toContain('data-review-choose="stop"');
    expect(html).not.toContain('value="stop"');
    expect(html).not.toContain('value="split"');
  }
});

test("a recommended split leads the transcript and refused decisions retain the optional note", () => {
  const snapshot = roundsAsk("Q-RSPLIT", { split: true, recommendSplit: "Two <modules>." });
  const html = page(snapshot, "simple");
  expect(html).toContain("Two &lt;modules&gt;.");
  expect(html).toContain('class="btn primary" type="submit" name="decision" value="split"');
  setLinkAskDraft("Q-RSPLIT", "Keep <this>.");
  setLinkAskStatus("Q-RSPLIT", "Only the owner can decide.", false, "refused");
  const locked = page(snapshot, "detailed");
  expect(locked).toContain('data-review-panel="rethink"><textarea');
  expect(locked).toContain("Keep &lt;this&gt;.</textarea>");
  expect(locked).toContain("Only the owner can decide.");
  for (const option of ["split", "continue", "stop", "rethink"]) {
    expect(locked).toContain(`value="${option}" disabled`);
  }
});
