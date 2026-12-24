import { createNeedsInput } from "./needs-input";
import { describe, expect, test } from "bun:test";
import { GENERATED_AT_HEADER, type QuestionCard, type QuestionListResponse } from "../contract";
import { questionCardFixture as card } from "../../test/fixtures";
import { createPageLoader } from "./page-loader";
import { createResourceReader } from "./resource-reader";
import { questionContext, renderQuestions, type QuestionsView } from "./questions";

const AT = "2026-11-02T09:00:00.000Z";

type Sent = { path: string; match: string | null; answer(response: Response): void };

function loader(reader = { id: "member-a" }) {
  const sent: Sent[] = [];
  const pages = createPageLoader({
    reader: () => reader.id,
    signedIn: async () => true,
    resources: createResourceReader(
      (path, init) =>
        new Promise<Response>((resolve) => {
          sent.push({
            path,
            match: new Headers(init.headers).get("If-None-Match"),
            answer: resolve,
          });
        }),
    ),
  });
  return { pages, sent, reader };
}

const list = (...ids: string[]): QuestionListResponse => ({
  source: "live",
  generatedAt: AT,
  questions: ids.map((id) => card(id)),
});
const detail = (id: string) =>
  Response.json(
    { source: "live", generatedAt: AT, question: card(id) },
    { headers: { ETag: `W/"${id}"` } },
  );
const listed = (...ids: string[]) => Response.json(list(...ids), { headers: { ETag: 'W/"list"' } });
const status = (code: number) => Response.json({ error: "Not found" }, { status: code });

async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
}

describe("question page loading", () => {
  test("a selected question also reads the list it stands next to", async () => {
    const { pages, sent } = loader();
    const all = pages.load({ view: "questions", id: null });
    await settle();
    sent[0]!.answer(listed("q-1"));
    expect(await all).toBe("applied");
    pages.navigate();
    const one = pages.load({ view: "questions", id: "q-1" });
    await settle();
    sent[1]!.answer(detail("q-1"));
    sent[2]!.answer(listed("q-1", "q-2"));
    expect(await one).toBe("applied");
    expect(sent.map((entry) => entry.path)).toEqual([
      "/api/questions",
      "/api/questions/q-1",
      "/api/questions",
    ]);
    expect(pages.data.question?.question.id).toBe("q-1");
    expect(pages.data.questions?.questions).toHaveLength(2);
  });

  test("a list that can't be read leaves the selected question readable", async () => {
    const { pages, sent } = loader();
    const one = pages.load({ view: "questions", id: "q-1" });
    await settle();
    sent[0]!.answer(detail("q-1"));
    sent[1]!.answer(status(500));
    expect(await one).toBe("applied");
    expect(pages.data.question?.question.id).toBe("q-1");
    expect(pages.data.questions).toBeNull();
  });

  test("late success, error and 404 for the question left behind are dropped", async () => {
    const { pages, sent } = loader();
    const left = [
      pages.load({ view: "questions", id: "q-1" }),
      pages.load({ view: "questions", id: "q-1" }),
      pages.load({ view: "questions", id: "q-1" }),
    ];
    await settle();
    pages.navigate();
    const shown = pages.load({ view: "questions", id: "q-2" });
    await settle();
    sent[6]!.answer(detail("q-2"));
    sent[7]!.answer(listed("q-2"));
    expect(await shown).toBe("applied");
    sent[0]!.answer(detail("q-1"));
    sent[2]!.answer(status(500));
    sent[4]!.answer(status(404));
    for (const late of [1, 3, 5]) sent[late]!.answer(listed("q-1"));
    expect(await Promise.all(left)).toEqual(["stale", "stale", "stale"]);
    expect(pages.data.question?.question.id).toBe("q-2");
    expect(pages.data.missingQuestion).toBeNull();
  });

  test("a 404 marks the question missing; a body for another question is refused", async () => {
    const { pages, sent } = loader();
    const gone = pages.load({ view: "questions", id: "q-9" });
    await settle();
    sent[0]!.answer(status(404));
    sent[1]!.answer(listed("q-1"));
    expect(await gone).toBe("applied");
    expect(pages.data.missingQuestion).toBe("q-9");
    expect(pages.data.questions?.questions).toHaveLength(1);
    const wrong = pages.load({ view: "questions", id: "q-1" });
    await settle();
    sent[2]!.answer(detail("q-2"));
    sent[3]!.answer(listed("q-1"));
    expect(await wrong).toEqual({ error: "The engine returned another question" });
  });

  test("a reader change drops the old reader's response and its ETag", async () => {
    const { pages, sent, reader } = loader();
    const first = pages.load({ view: "questions", id: null });
    await settle();
    sent[0]!.answer(listed("q-1"));
    await first;
    const late = pages.load({ view: "questions", id: null });
    await settle();
    expect(sent[1]!.match).toBe('W/"list"');
    reader.id = "member-b";
    pages.reset();
    expect(pages.data.questions).toBeNull();
    sent[1]!.answer(listed("q-1", "q-secret"));
    expect(await late).toBe("stale");
    const fresh = pages.load({ view: "questions", id: null });
    await settle();
    expect(sent[2]!.match).toBeNull();
    sent[2]!.answer(listed("q-2"));
    await fresh;
    expect(pages.data.questions?.questions.map((question) => question.id)).toEqual(["q-2"]);
  });

  test("a 304 keeps the list and takes the new generatedAt", async () => {
    const { pages, sent } = loader();
    const first = pages.load({ view: "questions", id: null });
    await settle();
    sent[0]!.answer(listed("q-1"));
    await first;
    const later = "2026-11-02T09:00:05.000Z";
    const again = pages.load({ view: "questions", id: null });
    await settle();
    sent[1]!.answer(new Response(null, { status: 304, headers: { [GENERATED_AT_HEADER]: later } }));
    await again;
    expect(pages.data.questions?.generatedAt).toBe(later);
    expect(pages.data.questions?.questions[0]?.id).toBe("q-1");
  });
});

describe("question list and rail", () => {
  const view = (patch: Partial<QuestionsView>): QuestionsView => ({
    selected: null,
    list: null,
    detail: null,
    missing: false,
    error: null,
    ...patch,
  });
  const of = (...questions: QuestionCard[]): QuestionListResponse => ({ ...list(), questions });
  const rows = (html: string) =>
    [...html.matchAll(/data-question-row="([^"]+)"/g)].map((match) => match[1]);
  const selectedRow = (html: string) =>
    html.match(
      /class="ds-row questions-row" data-selected="true"[^>]*data-question-row="([^"]+)"/,
    )?.[1] ?? html.match(/data-question-row="([^"]+)"[^>]*data-selected="true"/)?.[1];

  test("rows are oldest first with a tally, and the first one is read in the rail", () => {
    const later = { ...card("q-1", "PAS-1"), urgency: "normal" as const };
    const sooner = { ...card("q-2", "PAS-2"), askedAt: "2026-11-02T07:15:00.000Z" };
    const html = renderQuestions(view({ list: of(later, sooner) }));
    expect(rows(html)).toEqual(["q-2", "q-1"]);
    expect(selectedRow(html)).toBe("q-2");
    expect(html).toContain("<b>2</b> open");
    expect(html).toContain("<b>1</b> blocking");
    expect(html).toContain("Oldest first");
    expect(html).toContain('href="/issues/PAS-2"');
    expect(html).toContain('title="Ship it · decision"');
    expect(html).toContain(">1h 45m</span>");
    expect(html).toContain('id="q-q-2"');
    expect(html).not.toContain('id="q-q-1"');
    expect(html).toContain("An answered question leaves this list. Answers are given in Linear.");
  });

  test("the cursor names the row the rail shows, and an open question wins over it", () => {
    const both = list("q-1", "q-2");
    expect(selectedRow(renderQuestions(view({ list: both, cursor: "q-2" })))).toBe("q-2");
    expect(selectedRow(renderQuestions(view({ list: both, cursor: "gone" })))).toBe("q-1");
    const open = renderQuestions(view({ list: both, cursor: "q-1", selected: "q-2" }));
    expect(selectedRow(open)).toBe("q-2");
    expect(open).toContain('id="q-q-2"');
    expect(open).toContain("data-open");
    expect(renderQuestions(view({ list: both }))).not.toContain("data-open");
  });

  test("the rail numbers the options, says which is recommended and answers in Linear", () => {
    const question = {
      ...card("q-1"),
      claimedBy: "Jonas Berg",
      recommendedOption: 1,
      context: "Only two fit.\n\nsrc/a.ts\nconst side = null",
    };
    const html = renderQuestions(view({ list: of(question) }));
    expect(html).toContain("<dt>Claimed</dt><dd>Jonas Berg</dd>");
    expect(html).toContain("<dd><p>Which way?</p><p>Only two fit.</p></dd>");
    expect(html).toContain('<pre class="questions-code">src/a.ts\nconst side = null</pre>');
    expect(html).toContain(
      '<span class="questions-number">2</span><span>Right</span><span class="questions-recommended">recommended</span>',
    );
    expect(html).toContain(
      '<a class="btn primary" href="https://linear.app/paws/issue/PAS-1" target="_blank" rel="noopener noreferrer" data-question-primary>Answer in Linear</a>',
    );
    expect(html).not.toContain("data-question-answer");
    expect(html).toContain("answer in Linear");
  });

  test("work with no Linear issue is answered in the rail and never mentions Linear", () => {
    const question = { ...card("q-1"), answerable: true, links: [] };
    const html = renderQuestions(view({ list: of(question) }));
    expect(html).toContain('data-question-answer="q-1"');
    expect(html).toContain('type="submit" name="option" value="Left"');
    expect(html).toContain('<textarea name="answer"');
    expect(html).not.toContain("Linear");
  });

  test("a question Paws takes for a Linear issue keeps both ways to answer", () => {
    const html = renderQuestions(view({ list: of({ ...card("q-1"), answerable: true }) }));
    expect(html).toContain('data-question-answer="q-1"');
    expect(html).toContain("Answering here also posts your answer in Linear.");
    expect(html).toContain('<a class="btn" href="https://linear.app/paws/issue/PAS-1"');
  });

  test("the reader's own waits come first, once each, with a way to act on each", () => {
    const wait = (questionId: string | null, itemId: string, kind: "question" | "start") => ({
      questionId,
      itemId,
      itemKey: itemId,
      title: "Rotate keys",
      wait: kind,
      askedAt: Date.parse("2026-11-02T08:30:00.000Z"),
    });
    const needsInput = {
      count: 2,
      items: [wait("q-2", "PAS-1", "question"), wait(null, "PAS-7", "start")],
    };
    const html = renderQuestions(view({ list: list("q-1", "q-2"), needsInput }));
    const start = `wait-PAS-7-start-${Date.parse("2026-11-02T08:30:00.000Z")}`;
    expect(rows(html)).toEqual(["q-2", start, "q-1"]);
    expect(html).toContain("<b>3</b> open");
    expect(html.indexOf("Needs your input")).toBeLessThan(html.indexOf("Other questions"));
    const shown = renderQuestions(view({ list: list("q-1"), needsInput, cursor: start }));
    expect(shown).toContain(
      '<a class="btn primary" href="/issues/PAS-7" data-question-primary>Approve start</a>',
    );
    const only = renderQuestions(view({ list: list(), needsInput }));
    expect(only).toContain("Approve start");
    expect(only).not.toContain("Other questions");
  });

  test("a link ask says what it waits on and opens its decision card", () => {
    const ask = (kind: "rounds" | "risk") => ({
      ...card("q-1"),
      linkAsk: { kind, head: "b".repeat(40), title: "Stopped", detail: "", link: "" },
    });
    const rounds = renderQuestions(view({ list: of(ask("rounds")) }));
    expect(rounds).toContain("Ship it · review rounds");
    expect(rounds).toContain("Needs a person");
    expect(rounds).toContain('href="/issues/PAS-1#review-rounds" data-question-primary');
    const risk = renderQuestions(view({ list: of(ask("risk")) }));
    expect(risk).toContain('href="/issues/PAS-1#risk" data-question-primary>Review risk</a>');
    expect(risk).toContain('<a class="btn" href="https://linear.app/paws/issue/PAS-1"');
  });

  test("the missing, loading, empty and failed states", () => {
    const missing = renderQuestions(view({ selected: "q-9", list: list("q-1"), missing: true }));
    expect(missing).toContain("This question is answered");
    expect(missing).toContain('href="/questions"');
    expect(rows(missing)).toEqual(["q-1"]);
    expect(selectedRow(missing)).toBeUndefined();
    expect(renderQuestions(view({ selected: "q-1" }))).toContain("Loading questions");
    const empty = renderQuestions(view({ list: list() }));
    expect(empty).toContain(
      "No open questions. Paws asks here when the agent or Closeout needs a person, such as a spent fix budget or a bypass.",
    );
    expect(empty).toContain("<b>0</b> open");
    expect(empty).not.toContain("blocking");
    expect(empty).not.toContain("questions-rail");
    const failed = renderQuestions(view({ error: "Engine responded 500" }));
    expect(failed).toContain("Questions unavailable");
    expect(failed).toContain('data-action="refresh"');
  });

  test("context keeps sentences as prose and paths, output and fences as code", () => {
    expect(questionContext("Pick one.\n\nFAIL a.test.ts\nexpected: 0")).toEqual({
      prose: ["Pick one."],
      code: ["FAIL a.test.ts\nexpected: 0"],
    });
    expect(questionContext("Try this:\n- one\n- two\n\n```ts\nlet a = 1;\n```")).toEqual({
      prose: ["Try this:\n- one\n- two"],
      code: ["let a = 1;"],
    });
  });
});

test("recent results link by public key and acknowledge the exact result by item id", async () => {
  const result = {
    itemId: "opaque",
    itemKey: "PAWS-42",
    title: "Export <records>",
    state: "failed",
    endedAt: 1234,
  };
  let seen = false;
  const feed = createNeedsInput(undefined, async (url, init) => {
    if (init.method === "POST") {
      expect(url.pathname).toBe("/api/needs-input/seen");
      expect(url.searchParams.get("itemId")).toBe("opaque");
      expect(url.searchParams.get("endedAt")).toBe("1234");
      expect(new Headers(init.headers).get("x-paws-csrf")).toBe("token");
      seen = true;
      return new Response(null, { status: 204 });
    }
    return Response.json({ count: 0, items: [], results: seen ? [] : [result] });
  });
  const engine = "https://paws.example";
  await feed.refresh(engine);
  const html = renderQuestions({
    list: list(),
    needsInput: feed.current(),
    selected: null,
    detail: null,
    missing: false,
    error: null,
  });
  expect(html).toContain("Recent results");
  expect(html).toContain("/issues/PAWS-42");
  expect(html).toContain("Export &lt;records&gt;");
  expect(html).toContain('data-dismiss-result="opaque"');
  await feed.seen(engine, "opaque", "token");
  expect(feed.current()).toEqual({ count: 0, items: [] });
});
