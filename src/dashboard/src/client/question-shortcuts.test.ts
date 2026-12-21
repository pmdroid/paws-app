import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { questionShortcut } from "./question-shortcuts";

const saved = Reflect.get(globalThis, "document");
let window: Window;
let calls: string[];

beforeEach(() => {
  window = new Window({ url: "http://localhost/dashboard/questions" });
  Reflect.set(globalThis, "document", window.document);
  calls = [];
  window.document.addEventListener("click", (event) => {
    event.preventDefault();
    calls.push(`click ${(event.target as unknown as Element).getAttribute("href")}`);
  });
});
afterEach(() => Reflect.set(globalThis, "document", saved));

function rows(selected: string, rail = "") {
  window.document.body.innerHTML = `${["q-1", "wait-1", "q-2"]
    .map(
      (key) =>
        `<div data-question-row="${key}"${key.startsWith("q") ? ` data-question-id="${key}"` : ""}${key === selected ? ' data-selected="true"' : ""}><a data-question-open href="/questions/${key}">${key}</a></div>`,
    )
    .join("")}<aside class="questions-rail">${rail}</aside>`;
}

const press = (key: string, open = false) =>
  questionShortcut(key, {
    open,
    select: (row) => calls.push(`select ${row}`),
    navigate: (href) => calls.push(`navigate ${href}`),
  });

test("j and k move the row and stop at the ends", () => {
  rows("q-1");
  expect(press("j")).toBe(true);
  expect(press("k")).toBe(true);
  rows("q-2");
  press("k");
  press("j");
  expect(calls).toEqual(["select wait-1", "select wait-1"]);
});

test("with a question open, j and k open the next question and skip waits without one", () => {
  rows("q-1");
  press("j", true);
  rows("");
  press("j", true);
  expect(calls).toEqual(["navigate /questions/q-2", "navigate /questions/q-1"]);
});

test("enter opens the row unless a control has the focus", () => {
  rows("q-2", "<button>Answer</button>");
  expect(press("Enter")).toBe(true);
  window.document.querySelector("button")!.focus();
  expect(press("Enter")).toBe(false);
  expect(calls).toEqual(["click /questions/q-2"]);
});

test("a follows the primary link, else goes to the answer field", () => {
  rows("q-1", '<a data-question-primary href="https://linear.app/x">Answer in Linear</a>');
  expect(press("a")).toBe(true);
  expect(calls).toEqual(["click https://linear.app/x"]);
  rows("q-1", '<textarea name="answer"></textarea>');
  const field = window.document.querySelector("textarea")!;
  Reflect.set(field, "getClientRects", () => [{}]);
  expect(press("a")).toBe(true);
  expect(window.document.activeElement).toBe(field);
  rows("q-1");
  expect(press("a")).toBe(false);
  expect(press("x")).toBe(false);
});

test("a opens the question first where the rail is not shown", () => {
  rows("q-1", '<textarea name="answer"></textarea>');
  Reflect.set(window.document.querySelector("textarea")!, "getClientRects", () => []);
  expect(press("a")).toBe(true);
  expect(calls).toEqual(["click /questions/q-1"]);
});
