import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fullStatusFixture, pageData, statusFixture, workStatus } from "../../test/fixtures";
import type {
  ItemState,
  StatusQuestion,
  StatusSplit,
  StatusSplitChild,
  StatusSplitDraft,
} from "../contract";
import { issueQuestions } from "./issue-questions";
import { splitCard } from "./issue-split";
import {
  childProgress,
  splitBranch,
  splitRail,
  splitTally,
  subIssueBackLink,
  subIssueSections,
} from "./issue-split-progress";
import {
  questionAnswerDraft,
  setQuestionAnswerDraft,
  setQuestionAnswerSent,
} from "./question-answer";
import { submitQuestionAnswer } from "./question-answer-submit";
import { render } from "./render";
import { themedMarkup } from "./theme";

const draft = (title: string, waitsFor: number[] = []): StatusSplitDraft => ({
  title,
  acceptance: [`${title} has a test.`],
  waitsFor,
});

let nextSplit = 0;

const filed = (
  children: StatusSplitChild[],
  drafts: StatusSplitDraft[] = children.map((_, index) => draft(`Part ${index + 1}`)),
  change: Partial<StatusSplit> = {},
): StatusSplit => ({
  id: `split-${++nextSplit}`,
  status: "approved",
  questionId: null,
  stale: false,
  revision: 1,
  proposedAt: "2026-12-21T10:00:00.000Z",
  filedAt: "2026-12-21T10:05:00.000Z",
  closedAt: null,
  drafts,
  children,
  ...change,
});

const child = (
  position: number,
  state: ItemState | undefined,
  change: Partial<StatusSplitChild> = {},
): StatusSplitChild => {
  const identifier = `ENG-${201 + position}`;
  return {
    position,
    identifier,
    url: `https://linear.app/acme/issue/${identifier}`,
    merged: false,
    ...(state === undefined
      ? {}
      : {
          path: `/dashboard/issues/${identifier}`,
          state,
          questions: [],
          status: statusFixture({ state, blockers: [] }),
        }),
    ...change,
  };
};

const question = (id: string, itemId: string, change: Partial<StatusQuestion> = {}) =>
  ({
    id,
    itemId,
    runId: null,
    title: `Which cache does ${itemId} keep?`,
    body: "The reader and the writer disagree.",
    context: "",
    kind: "clarification",
    urgency: "blocking",
    options: ["Keep the reader's", "Keep the writer's"],
    recommendedOption: 0,
    askedAt: "2026-12-21T10:10:00.000Z",
    claimedBy: null,
    links: [],
    answerable: true,
    ...change,
  }) as StatusQuestion;

const card = (split: StatusSplit, tracker: string | null = "Linear") =>
  splitCard({ split, identifier: "ENG-102", tracker });

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

const row = (html: string, index: number) =>
  html.match(
    new RegExp(`data-split-child="${index}"[^]*?(?=<li class="issue-family-child|</ul>)`),
  )?.[0] ?? "";

test("a child that waits for its flow says so and links to its run", () => {
  const flow = { title: "Ask first", file: "default.yaml", why: "default" as const, waits: [] };
  const split = filed([
    child(0, "planning", { flow: { ...flow, run: "run-1" } }),
    child(1, "queued"),
  ]);
  expect(splitTally(split).kinds).toEqual(new Map([["flow", 1] as const, ["waiting", 1] as const]));
  const html = card(split);
  expect(html).toMatch(
    /data-split-child="0" data-child-progress="flow" href="[^"]*\/workflows\/runs\/run-1"/,
  );
  const waiting = text(row(html, 0));
  expect(waiting).toContain("Waits for its flow Open workflow →");
  expect(waiting).not.toContain("Runs in parallel.");
});

describe("merged count and Done", () => {
  test("no child merged", () => {
    const split = filed([child(0, "running"), child(1, "queued")]);
    const branch = splitBranch(split);
    expect(branch).toContain('data-split-merged="0" data-split-total="2"');
    expect(text(branch)).toContain("Split approved");
    expect(text(branch)).toContain("0 of 2 merged");
    expect(branch.match(/<i( class="done")?><\/i>/g)).toEqual(["<i></i>", "<i></i>"]);
  });

  test("one child merged", () => {
    const split = filed([
      child(0, "merged", { merged: true, mergedAt: "2026-12-21T21:52:00.000Z" }),
      child(1, "verifying"),
    ]);
    expect(splitTally(split)).toMatchObject({ total: 2, merged: 1 });
    expect(text(splitBranch(split))).toContain("1 of 2 merged");
    expect(splitBranch(split)).toContain('<i class="done"></i><i></i>');
    const html = card(split);
    expect(row(html, 0)).toContain('data-child-progress="merged"');
    expect(text(row(html, 0))).toContain("Merged at 21:52 UTC.");
    expect(text(row(html, 1))).toContain("Check and review it · Running");
    expect(text(row(html, 1))).toContain("Implementation Done Verification Working Merge");
    expect(text(html)).toContain("ENG-201 merged");
  });

  test("every child merged but the split not closed yet is not Done", () => {
    const split = filed([
      child(0, "merged", { merged: true }),
      child(1, "merged", { merged: true }),
    ]);
    expect(text(splitRail({ split }))).toContain("Paws is completing this issue.");
  });

  test("a closed split is Done", () => {
    const split = filed(
      [child(0, "merged", { merged: true }), child(1, "merged", { merged: true })],
      undefined,
      { closedAt: "2026-12-21T22:05:00.000Z" },
    );
    expect(text(splitRail({ split }))).toContain("Paws marked this issue done at 22:05 UTC.");
    expect(text(card(split))).toContain("Both sub-issues merged 22:05 Paws marked ENG-102 done.");
  });

  test("an item that merged before the split recorded it is still merging", () => {
    const progress = childProgress(filed([child(0, "merged")]), 0);
    expect(progress.kind).toBe("merging");
    expect(progress.stages.at(-1)).toMatchObject({ state: "current" });
  });

  test("an item that finished without a merge is not counted as merged", () => {
    const split = filed([child(0, "completed")]);
    expect(childProgress(split, 0)).toMatchObject({
      kind: "completed",
      label: "Completed",
    });
    expect(splitTally(split).merged).toBe(0);
  });
});

describe("children", () => {
  test("parallel children run side by side", () => {
    const split = filed([child(0, "queued"), child(1, "queued")]);
    const html = card(split);
    expect(text(row(html, 0))).toContain("Runs in parallel.");
    expect(text(row(html, 1))).toContain("Runs in parallel.");
    expect(text(splitRail({ split }))).toContain("Execution Parallel");
  });

  test("failed and stopped children say so and stop their stages", () => {
    const split = filed([child(0, "needs_human"), child(1, "stopped")]);
    const html = card(split);
    expect(text(row(html, 0))).toContain("Implementation Needs you Verification Not reached");
    expect(childProgress(split, 0)).toMatchObject({
      kind: "failed",
      label: "Check and review it · Stopped and needs a person",
    });
    expect(childProgress(split, 1).stages.map((stage) => stage.state)).toEqual([
      "current",
      "not_reached",
      "not_reached",
    ]);
    expect(text(row(html, 1))).toContain("Implementation Cancelled Verification Not reached");
  });

  test("each child opens its own Paws page, without a tracker link", () => {
    const html = card(filed([child(0, "running", { url: null })]));
    expect(row(html, 0)).toMatch(/href="[^"]*\/issues\/ENG-201">/);
    expect(text(row(html, 0))).toContain("ENG-201 Build it · Running Open issue →");
    expect(row(html, 0)).not.toContain("linear.app");
  });

  test("a child the viewer cannot open shows no progress and no question", () => {
    const split = filed([child(0, undefined)]);
    const html = card(split);
    expect(childProgress(split, 0)).toMatchObject({ kind: "unseen", stages: [] });
    expect(text(row(html, 0))).toContain("no Paws item for ENG-201 that you can open");
    expect(html).not.toContain("/issues/ENG-201");
    expect(html).not.toContain("data-split-question");
  });

  test("a downstream child stays blocked until its dependency merges, naming it", () => {
    const drafts = [draft("Move the reader"), draft("Move the writer", [0])];
    const status = workStatus({ means: "waiting", line: "Waiting for ENG-201" });
    const waiting = filed([child(0, "running"), child(1, "queued", { status })], drafts);
    expect(childProgress(waiting, 1)).toMatchObject({
      kind: "blocked",
      label: "Waiting for ENG-201",
      waitsOn: ["ENG-201"],
    });
    const html = card(waiting);
    expect(text(row(html, 1))).toContain("Work starts automatically after ENG-201 merges.");
    expect(text(splitRail({ split: waiting }))).toContain(
      "Execution Sequential Dependencies ENG-202 waits for ENG-201. Paws starts it when that change merges.",
    );

    const recording = filed([child(0, "merged"), child(1, "queued")], drafts);
    expect(childProgress(recording, 1).kind).toBe("blocked");

    const unblocked = filed([child(0, "merged", { merged: true }), child(1, "queued")], drafts);
    expect(childProgress(unblocked, 1)).toMatchObject({ kind: "waiting", waitsOn: [] });
    expect(text(row(card(unblocked), 1))).toContain("Waited for ENG-201, now merged.");
  });

  test("a dependency that was never filed is named by its draft", () => {
    const drafts = [draft("Move the reader"), draft("Move the writer", [0])];
    const split = filed([child(1, undefined)], drafts);
    expect(childProgress(split, 1).label).toBe("Waiting for 1. Move the reader");
  });
});

describe("children's questions", () => {
  test("several open questions show above the list, each naming its child", () => {
    const split = filed([
      child(0, "awaiting_input", { questions: [question("q-a", "ENG-201")] }),
      child(1, "awaiting_input", {
        questions: [question("q-b", "ENG-202"), question("q-c", "ENG-202")],
      }),
    ]);
    const html = card(split);
    expect(html.indexOf("data-split-question=")).toBeLessThan(html.indexOf('data-split-child="0"'));
    for (const [id, itemId] of [
      ["q-a", "ENG-201"],
      ["q-b", "ENG-202"],
      ["q-c", "ENG-202"],
    ])
      expect(html).toContain(`data-split-question="${id}" data-split-question-child="${itemId}"`);
    expect(html).toContain('data-question-answer="q-a"');
    expect(html).toContain('data-question-answer="q-c"');
    expect(text(html)).toContain("Reply to ENG-202");
    expect(text(html)).toContain("ENG-202 asked for guidance");
  });

  test("a decision answered on the child page links there instead of replying inline", () => {
    const ask = question("q-limit", "ENG-201", {
      linkAsk: {
        kind: "spend",
        title: "The agent spent its budget",
        decisions: ["continue", "stop"],
      } as unknown as StatusQuestion["linkAsk"],
    });
    const html = card(filed([child(0, "awaiting_input", { questions: [ask] })]));
    expect(html).not.toContain('data-question-answer="q-limit"');
    expect(html).toMatch(/href="[^"]*\/issues\/ENG-201#[^"]+"/);
  });

  test("a typed draft survives a repaint and shows on the child's own page", () => {
    const ask = question("q-draft", "ENG-201");
    const split = filed([child(0, "awaiting_input", { questions: [ask] })]);
    setQuestionAnswerDraft("q-draft", "Keep the reader's, and drop the writer's copy");
    card(split);
    expect(card(split)).toContain(
      "Keep the reader&#39;s, and drop the writer&#39;s copy</textarea>",
    );
    expect(issueQuestions("ENG-201", [ask], { tracker: null })).toContain(
      "Keep the reader&#39;s, and drop the writer&#39;s copy</textarea>",
    );
  });

  test("a question answered elsewhere keeps the unsent reply on the parent", () => {
    const ask = question("q-elsewhere", "ENG-201");
    const split = filed([child(0, "awaiting_input", { questions: [ask] })]);
    card(split);
    setQuestionAnswerDraft("q-elsewhere", "Keep the writer's");
    const after = card({
      ...split,
      children: [child(0, "running", { questions: [] })],
    });
    expect(after).toContain('data-closed-question="q-elsewhere"');
    expect(text(after)).toContain("This question closed before your reply was sent.");
    expect(after).toContain("Keep the writer&#39;s");
    expect(questionAnswerDraft("q-elsewhere")).toBe("");
  });

  test("a sent reply shows on the parent and on the child's page once its question closes", () => {
    const ask = question("q-sent", "ENG-201");
    const split = filed([child(0, "awaiting_input", { questions: [ask] })]);
    card(split);
    setQuestionAnswerSent("q-sent", "Keep the reader's");
    const answered = { ...split, children: [child(0, "running", { questions: [] })] };
    expect(text(card(answered))).toContain(
      "Reply sent to ENG-201 Which cache does ENG-201 keep? Keep the reader",
    );
    expect(text(card(answered))).toContain("The agent resumed work.");
    expect(text(issueQuestions("ENG-201", [], { tracker: null }))).toContain(
      "Your reply was sent: Keep the reader",
    );
    expect(issueQuestions("ENG-999", [], { tracker: null })).toBe("");
  });
});

describe("the parent issue page", () => {
  const parent = (split: StatusSplit, mode?: "simple" | "detailed") => {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
    data.issue!.issue.state = "completed";
    data.issue!.issue.status =
      split.closedAt === null
        ? workStatus({ means: "waiting", line: "Waiting for its sub-issues" })
        : statusFixture({ state: "completed", blockers: [] });
    data.issue!.questions = [];
    data.issue!.split = split;
    return render({
      phase: "ready",
      error: null,
      engineUrl: null,
      ...data,
      ...(mode ? { issueViewMode: mode } : {}),
    }).content as string;
  };

  for (const mode of ["simple", "detailed", undefined] as const)
    test(`waits for open sub-issues instead of showing Done (${mode ?? "legacy"} view)`, () => {
      const html = parent(filed([child(0, "running"), child(1, "merged", { merged: true })]), mode);
      expect(text(html)).toContain("Waiting for its sub-issues");
      if (mode) {
        expect(html).not.toContain('data-issue-status="done"');
        expect(html).toContain('class="issue-family-branch" data-split-merged="1"');
        expect(html).not.toContain('class="issue-stages"');
        expect(html).not.toContain('data-issue-next="');
        expect(text(html)).toContain("Split details Approved By a person");
        expect(html).toContain('class="issue-family-activity"');
        expect(html.indexOf("issue-family-rail")).toBeLessThan(html.indexOf(">Issue details<"));
        expect(html.includes(">Run details<")).toBe(mode === "detailed");
      }
    });

  test("a child's question leads the parent's page", () => {
    const html = parent(
      filed([child(0, "awaiting_input", { questions: [question("q-next", "ENG-201")] })]),
      "simple",
    );
    expect(html).toContain('data-issue-status="waiting"');
    expect(text(html)).toContain("Reply to ENG-201");
    expect(html.indexOf('data-question-answer="q-next"')).toBeLessThan(
      html.indexOf("issue-family-heading"),
    );
  });

  test("the family page goes through the dashboard's markup renderer", () => {
    const html = parent(
      filed([child(0, "merged", { merged: true }), child(1, "verifying")]),
      "detailed",
    );
    const themed = renderToStaticMarkup(createElement(Fragment, null, themedMarkup(html)));
    expect(themed).toMatch(/class="issue-family-stage-rule[ "]/);
  });

  test("a closed split stays on the family page as Done", () => {
    const split = filed([child(0, "merged", { merged: true })], undefined, {
      closedAt: "2026-12-21T12:00:00.000Z",
    });
    const html = parent(split, "simple");
    expect(html).toContain('data-issue-status="done"');
    expect(text(html)).toContain("Completed Split approved");
    expect(text(html)).toContain("1 of 1 merged");
  });
});

describe("the sub-issue page", () => {
  const drafts = [
    {
      ...draft("Match one passage"),
      problem: "Overlapping matches are ambiguous.",
      change: ["Add a matcher."],
      leaveAlone: "Storage.",
      sizeBudget: 90,
    },
    draft("Save the edit", [0]),
  ];
  const parentSplit = filed([child(0, "running"), child(1, "queued")], drafts);

  test("names its parent, its draft and the sub-issue it waits for", () => {
    const first = {
      splitParent: {
        identifier: "ENG-102",
        path: "/dashboard/issues/ENG-102",
        position: 0,
        split: parentSplit,
      },
    };
    expect(text(subIssueBackLink(first)).trim()).toBe("← Parent issue ENG-102");
    expect(subIssueBackLink(first)).toMatch(/href="[^"]*\/issues\/ENG-102"/);
    expect(text(subIssueSections(first))).toBe(
      " Overlapping matches are ambiguous. Proposed change Add a matcher. Acceptance criteria Match one passage has a test. Out of scope Storage. ",
    );
    expect(text(splitRail(first))).toContain(
      "Parent ENG-102 Change limit 90 lines Required by ENG-202 Save the edit",
    );
    const second = { splitParent: { ...first.splitParent, position: 1 } };
    expect(text(splitRail(second))).toContain("Depends on ENG-201 Match one passage");
  });

  test("the sub-issue's own page links back and shows its description and rail", () => {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
    data.issue!.splitParent = {
      identifier: "ENG-100",
      path: "/dashboard/issues/ENG-100",
      position: 0,
      split: parentSplit,
    };
    const html = render({
      phase: "ready",
      error: null,
      engineUrl: null,
      ...data,
      issueViewMode: "detailed",
    }).content as string;
    expect(html).toContain('class="issue-family-back"');
    expect(html.indexOf("issue-family-back")).toBeLessThan(html.indexOf("issue-title"));
    expect(html).toContain('class="issue-family-description"');
    expect(text(html)).toContain("Issue details Parent ENG-100 Change limit 90 lines");
  });

  test("a parent the viewer cannot open is named without a link or draft", () => {
    const hidden = { splitParent: { identifier: "ENG-102", position: 0 } };
    expect(subIssueBackLink(hidden)).not.toContain("href");
    expect(subIssueSections(hidden)).toBe("");
    expect(text(splitRail(hidden))).toBe(" Issue details Parent ENG-102 ");
  });
});

describe("replying to a child", () => {
  const realFetch = globalThis.fetch;
  const DOM_GLOBALS = [
    "document",
    "HTMLFormElement",
    "HTMLButtonElement",
    "HTMLTextAreaElement",
  ] as const;
  const saved = new Map<string, unknown>();
  let window: Window;
  let requests: { url: string; body: unknown }[];

  beforeEach(() => {
    window = new Window({ url: "http://127.0.0.1:8787/dashboard/issues/ENG-102" });
    for (const name of DOM_GLOBALS) {
      saved.set(name, (globalThis as Record<string, unknown>)[name]);
      (globalThis as Record<string, unknown>)[name] = (
        window as unknown as Record<string, unknown>
      )[name];
    }
    window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
    requests = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, body: JSON.parse(String(init.body)) });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
    saved.clear();
    await window.happyDOM.close();
  });

  test("the reply posts once to the targeted child's question through the answer route", async () => {
    const run = crypto.randomUUID();
    const split = filed([
      child(0, "awaiting_input", { questions: [question(`q-first-${run}`, "ENG-201")] }),
      child(1, "awaiting_input", { questions: [question(`q-second-${run}`, "ENG-202")] }),
    ]);
    window.document.body.innerHTML = card(split);
    const form = window.document.querySelector('form[data-split-question-child="ENG-202"]')!;
    form.querySelector("textarea")!.value = "Keep the writer's";
    let reloaded!: () => void;
    const done = new Promise<void>((resolve) => (reloaded = resolve));
    form.addEventListener("submit", (event) => {
      submitQuestionAnswer(event as unknown as SubmitEvent, async () => reloaded());
    });
    const submit = () =>
      form.dispatchEvent(new window.SubmitEvent("submit", { bubbles: true, cancelable: true }));
    submit();
    submit();
    await done;
    expect(requests).toEqual([
      {
        url: "/api/questions/answer",
        body: { questionId: `q-second-${run}`, answer: "Keep the writer's" },
      },
    ]);
  });
});
