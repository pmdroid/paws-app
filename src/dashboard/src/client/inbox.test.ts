import { expect, test } from "bun:test";
import { fullStatusFixture, overviewOf, workStatus } from "../../test/fixtures";
import { conversations } from "./inbox";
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
  overview.issues = [{ ...item, state: "queued", run: null, blockers: ["HIDDEN"] }];
  expect(conversations(overview)).toHaveLength(0);
  overview.issues[0]!.status = workStatus({ means: "person", line: "Stopped and needs a person" });
  const [thread] = conversations(overview);
  expect(thread?.blockedBy).toEqual([]);
  expect(thread?.needs).toBe(true);
  overview.issues.push({ ...item, state: "queued", id: "HIDDEN", title: "Available now" });
  expect(conversations(overview)[0]?.blockedBy).toEqual([{ id: "HIDDEN", title: "Available now" }]);
});

test("a question and its updates share a thread, and only a new event changes its read position", () => {
  const overview = overviewOf(fullStatusFixture());
  const question = overview.questions[0]!;
  const item = overview.issues.find((row) => row.id === question.itemId)!;
  const at = overview.generatedAt;
  item.message = { id: 1, preview: "Private message", at };
  const threads = conversations(overview);
  expect(threads.filter((t) => t.id === item.id)).toHaveLength(1);
  const current = () => conversations(overview).find((t) => t.id === item.id)!;
  expect(current().label).toBe("Question");
  expect(current().preview).toBe(question.title);
  question.undeliveredTo = "Team chat";
  expect(current().preview).toBe("Not delivered to Team chat · " + question.title);
  delete question.undeliveredTo;
  const key = current().signature;
  expect(key).not.toContain("Private message");
  overview.generatedAt = new Date(Date.parse(at) + 60000).toISOString();
  expect(current().signature).toBe(key);
  item.message.id = 2;
  expect(current().signature).not.toBe(key);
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
