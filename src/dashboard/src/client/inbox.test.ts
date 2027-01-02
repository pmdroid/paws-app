import { expect, test } from "bun:test";
import { fullStatusFixture, overviewOf, workStatus } from "../../test/fixtures";
import { shown } from "../../test/place";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import { Inbox, conversations, isUnread } from "./inbox";
import { showsBacklog, showsBoard } from "./board-view";

test("only the unfiltered Issues route defaults to Board, retaining repository and project links", () => {
  const route = { view: "issues", id: null } as const;
  for (const url of ["", "?project=one", "?repo=one%2Ftwo", "?q=two", "?view=board"])
    expect(showsBoard(route, url)).toBe(true);
  for (const url of ["?state=archived", "?view=list", "?state=needs&project=two"])
    expect(showsBoard(route, url)).toBe(false);
  expect(showsBoard({ ...route, id: "ENG-1" }, "")).toBe(false);
  expect(showsBoard({ view: "overview" }, "")).toBe(false);
});

test("the inbox leaves silent work on the board and a blocker must be visible to be linked", () => {
  const overview = overviewOf(fullStatusFixture());
  const item = overview.issues[0]!;
  overview.questions = [];
  overview.issues = [{ ...item, ...shown("slot"), blockers: ["HIDDEN"] }];
  expect(conversations(overview)).toHaveLength(0);
  overview.issues[0]!.status = workStatus({ means: "person", line: "Stopped and needs a person" });
  const [thread] = conversations(overview);
  expect(thread?.blockedBy).toEqual([]);
  expect(thread?.needs).toBe(true);
  overview.issues.push({ ...item, ...shown("slot"), id: "HIDDEN", title: "Available now" });
  expect(conversations(overview)[0]?.blockedBy).toEqual([{ id: "HIDDEN", title: "Available now" }]);
});

test("a question, its reason and a pull request are one entry, and only a new event is unread", () => {
  const overview = overviewOf(fullStatusFixture());
  const question = overview.questions[0]!;
  const item = overview.issues.find((row) => row.id === question.itemId)!;
  const at = overview.generatedAt;
  question.linkAsk = null;
  item.status = workStatus({ means: "person", line: "Waits for an answer" });
  item.inbox = { kind: "pull", id: "7", at, text: "Pull request #7 is open" };
  const threads = conversations(overview);
  expect(threads.filter((t) => t.id === item.id)).toHaveLength(1);
  const current = () => conversations(overview).find((t) => t.id === item.id)!;
  expect(current()).toMatchObject({ label: "Question", preview: question.title, needs: true });
  question.undeliveredTo = "Team chat";
  expect(current().preview).toBe("Not delivered to Team chat · " + question.title);
  delete question.undeliveredTo;
  const read = { [item.id]: current().events };
  overview.generatedAt = new Date(Date.parse(at) + 60000).toISOString();
  expect(isUnread(read, current())).toBe(false);

  /* Invariant: The answered question leaves Needs you, and the pull request below it was read with it. */
  overview.questions = overview.questions.filter((one) => one !== question);
  item.status = workStatus({ means: "working", line: "Running" });
  expect(current()).toMatchObject({ label: "Pull request", needs: false });
  expect(isUnread(read, current())).toBe(false);
  item.inbox = { kind: "merged", id: item.id, at, text: "Merged #7" };
  expect(current()).toMatchObject({ label: "Merged", preview: "Merged #7", needs: false });
  expect(isUnread(read, current())).toBe(true);
  delete item.inbox;
  expect(conversations(overview).some((t) => t.id === item.id)).toBe(false);
});

test("an approval is called an approval, and paused work is listed for its question only", () => {
  const overview = overviewOf(fullStatusFixture());
  const item = overview.issues[0]!;
  overview.issues = [{ ...item, status: workStatus({ means: "paused", line: "Paused" }) }];
  overview.questions = [];
  expect(conversations(overview)).toEqual([]);
  const linkAsk = { kind: "risk" as const, title: "High risk", detail: "" };
  overview.questions = [{ id: "q", itemId: item.id, title: "High risk", linkAsk }];
  expect(conversations(overview)[0]).toMatchObject({ label: "Approval", needs: true });
  overview.questions[0]!.linkAsk = { ...linkAsk, kind: "question" };
  expect(conversations(overview)[0]).toMatchObject({ label: "Question", needs: true });
});

test("an empty inbox says so and leads to the issues", () => {
  const empty = { ...overviewOf(fullStatusFixture()), issues: [], questions: [] };
  const matchMedia = Reflect.get(globalThis, "matchMedia");
  Object.assign(globalThis, { matchMedia: () => ({ matches: false }) });
  try {
    const html = renderToStaticMarkup(
      createElement(Inbox, {
        ...{ overview: empty, setup: null, search: "", navigate: () => {} },
        ...{ summary: () => {}, renderConversation: () => "", seen: () => {} },
      }),
    );
    expect(html).toContain("<h2>Nothing new</h2>");
    expect(html).toContain('<a href="/issues">Open Issues</a>');
  } finally {
    Object.assign(globalThis, { matchMedia });
  }
});
test("direct backlog links show proposal actions without dropping advanced list filters", () => {
  expect(showsBacklog("?state=backlog&owner=mine&project=p&q=test")).toBe(true);
  for (const query of [
    "?state=active",
    "?state=backlog&view=list",
    "?state=backlog&repo=web",
    "?state=backlog&preview=PAWS-21",
    "?state=backlog&sort=Title",
  ])
    expect(showsBacklog(query)).toBe(false);
});
