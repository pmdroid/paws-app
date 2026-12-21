import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import type {
  ItemState,
  StatusQuestion,
  StatusSplit,
  StatusSplitChild,
  StatusSplitDraft,
} from "../contract";
import { issueQuestions } from "./issue-questions";
import { splitCard } from "./issue-split";
import { childProgress, splitTally, splitWait } from "./issue-split-progress";
import {
  questionAnswerDraft,
  setQuestionAnswerDraft,
  setQuestionAnswerSent,
} from "./question-answer";
import { submitQuestionAnswer } from "./question-answer-submit";
import { render } from "./render";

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
      : { path: `/dashboard/issues/${identifier}`, state, questions: [] }),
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

const card = (split: StatusSplit, linear = true) =>
  splitCard({ split, identifier: "ENG-102", linear });

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

const row = (html: string, index: number) =>
  html.match(
    new RegExp(`<li data-split-child="${index}"[^]*?</li>(?=<li data-split-child|</ul>)`),
  )?.[0] ?? "";

describe("merged count and Done", () => {
  test("no child merged", () => {
    const split = filed([child(0, "running"), child(1, "queued")]);
    const html = card(split);
    expect(html).toContain('data-split-merged="0" data-split-total="2"');
    expect(text(html)).toContain("0 of 2 merged. 1 is working, 1 is queued.");
    expect(html).toContain('<progress class="meter" max="2" value="0"');
    expect(text(html)).not.toContain("all merged");
  });

  test("one child merged", () => {
    const split = filed([child(0, "merged", { merged: true }), child(1, "verifying")]);
    expect(splitTally(split)).toMatchObject({ total: 2, merged: 1 });
    const html = card(split);
    expect(text(html)).toContain("1 of 2 merged. 1 is in verification.");
    expect(row(html, 0)).toContain('data-child-progress="merged"');
    expect(text(row(html, 1))).toContain("Implementation Done Verification In progress Merge");
  });

  test("every child merged but the split not closed yet is not Done", () => {
    const split = filed([
      child(0, "merged", { merged: true }),
      child(1, "merged", { merged: true }),
    ]);
    const html = card(split);
    expect(text(html)).toContain("2 of 2 merged. Paws is completing ENG-102.");
    expect(text(html)).not.toContain("all merged");
  });

  test("a closed split is Done", () => {
    const split = filed(
      [child(0, "merged", { merged: true }), child(1, "merged", { merged: true })],
      undefined,
      { closedAt: "2026-12-21T12:00:00.000Z" },
    );
    const html = card(split);
    expect(text(html)).toContain("Split into 2 sub-issues, all merged");
    expect(text(html)).toContain("2 of 2 merged. ENG-102 is complete.");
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
      label: "Finished without a merge",
    });
    expect(splitTally(split).merged).toBe(0);
  });
});

describe("children", () => {
  test("parallel children run side by side", () => {
    const html = card(filed([child(0, "running"), child(1, "running")]));
    expect(text(row(html, 0))).toContain("Runs in parallel.");
    expect(text(row(html, 1))).toContain("Runs in parallel.");
    expect(html).not.toContain("data-split-waits");
    expect(text(html)).toContain("2 are working");
  });

  test("failed and stopped children say so and stop their stages", () => {
    const split = filed([child(0, "needs_human"), child(1, "stopped")]);
    const html = card(split);
    expect(text(html)).toContain("0 of 2 merged. 1 failed, 1 stopped.");
    expect(childProgress(split, 0)).toMatchObject({ kind: "failed", label: "Failed" });
    expect(childProgress(split, 1).stages.map((stage) => stage.state)).toEqual([
      "current",
      "not_reached",
      "not_reached",
    ]);
    expect(text(row(html, 1))).toContain("Implementation Stopped Verification Not reached");
  });

  test("each child opens its own Paws page, without a tracker link", () => {
    const html = card(filed([child(0, "running", { url: null })]));
    expect(row(html, 0)).toMatch(/href="[^"]*\/issues\/ENG-201"><span class="lin-id">ENG-201/);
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
    const waiting = filed([child(0, "running"), child(1, "queued")], drafts);
    expect(childProgress(waiting, 1)).toMatchObject({
      kind: "blocked",
      label: "Blocked until ENG-201 merges",
      waitsOn: ["ENG-201"],
    });
    const html = card(waiting);
    expect(text(row(html, 1))).toContain("Starts when ENG-201 merges.");
    expect(text(html)).toContain("1 is blocked on a merge");

    // The dependency's item merged, but the split has not recorded it: still blocked.
    const recording = filed([child(0, "merged"), child(1, "queued")], drafts);
    expect(childProgress(recording, 1).kind).toBe("blocked");

    const unblocked = filed([child(0, "merged", { merged: true }), child(1, "queued")], drafts);
    expect(childProgress(unblocked, 1)).toMatchObject({ kind: "waiting", waitsOn: [] });
    expect(text(row(card(unblocked), 1))).toContain("Waited for ENG-201, now merged.");
  });

  test("a dependency that was never filed is named by its draft", () => {
    const drafts = [draft("Move the reader"), draft("Move the writer", [0])];
    const split = filed([child(1, "queued")], drafts);
    expect(childProgress(split, 1).label).toBe("Blocked until 1. Move the reader merges");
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
    expect(text(html)).toContain("3 sub-issue questions need an answer");
    expect(html.indexOf("data-split-question=")).toBeLessThan(html.indexOf('data-split-child="0"'));
    for (const [id, itemId] of [
      ["q-a", "ENG-201"],
      ["q-b", "ENG-202"],
      ["q-c", "ENG-202"],
    ])
      expect(html).toContain(`data-split-question="${id}" data-split-question-child="${itemId}"`);
    expect(html).toContain('data-question-answer="q-a"');
    expect(html).toContain('data-question-answer="q-c"');
    expect(text(html)).toContain("Your reply goes to this question of ENG-202 only");
    expect(text(html)).toContain("2 need an answer");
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
    expect(issueQuestions("ENG-201", [ask], { linear: false })).toContain(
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
    expect(text(card(answered))).toContain("Your reply to ENG-201 was sent: Keep the reader");
    expect(text(issueQuestions("ENG-201", [], { linear: false }))).toContain(
      "Your reply was sent: Keep the reader",
    );
    expect(issueQuestions("ENG-999", [], { linear: false })).toBe("");
  });
});

describe("the parent issue page", () => {
  const parent = (split: StatusSplit, mode?: "simple" | "detailed") => {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
    data.issue!.issue.state = "completed";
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
      expect(text(html)).toContain("Waiting for sub-issues");
      if (mode) {
        expect(html).toContain('data-issue-next="split-waiting"');
        expect(text(html)).toContain("1 of 2 sub-issues merged.");
        expect(html).not.toContain('data-issue-status="done"');
      }
    });

  test("a child's question is the parent's next action", () => {
    const html = parent(
      filed([child(0, "awaiting_input", { questions: [question("q-next", "ENG-201")] })]),
      "simple",
    );
    expect(html).toContain('data-issue-next="split-question"');
    expect(text(html)).toContain("A sub-issue needs your answer");
    expect(html).toContain('href="#issue-split"');
  });

  test("a closed split is no longer waiting", () => {
    const split = filed([child(0, "merged", { merged: true })], undefined, {
      closedAt: "2026-12-21T12:00:00.000Z",
    });
    expect(splitWait(split)).toBeNull();
    expect(text(parent(split, "simple"))).not.toContain("Waiting for sub-issues");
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
    // The answer module keeps each question's lock for the page's lifetime, and
    // the stress job reruns this file in one process, so every run needs fresh ids.
    const run = crypto.randomUUID();
    const split = filed([
      child(0, "awaiting_input", { questions: [question(`q-first-${run}`, "ENG-201")] }),
      child(1, "awaiting_input", { questions: [question(`q-second-${run}`, "ENG-202")] }),
    ]);
    window.document.body.innerHTML = card(split);
    const form = window.document.querySelector('[data-split-question-child="ENG-202"] form')!;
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
