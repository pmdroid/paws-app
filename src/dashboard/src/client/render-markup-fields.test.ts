import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { renderMarkup } from "./theme";
import { unmountReactRoots } from "./react-roots";

const DOM_GLOBALS = [
  "window",
  "document",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
] as const;
const saved = new Map<string, unknown>();
let window: Window;
let root: HTMLElement;

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard" });
  for (const name of DOM_GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as unknown as Parameters<typeof window.document.body.append>[0]);
});

afterEach(async () => {
  await unmountReactRoots();
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const field = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;

test("a typed, focused field keeps its value, focus and caret across a re-render", () => {
  renderMarkup(root, '<p>1 min ago</p><textarea id="answer"></textarea>');
  const answer = field<HTMLTextAreaElement>("#answer");
  answer.focus();
  answer.value = "Use the staging database";
  answer.setSelectionRange(4, 7, "backward");
  renderMarkup(root, '<p>2 min ago</p><textarea id="answer"></textarea>');
  const next = field<HTMLTextAreaElement>("#answer");
  expect(next).not.toBe(answer);
  expect(next.value).toBe("Use the staging database");
  expect(window.document.activeElement as unknown).toBe(next);
  expect([next.selectionStart, next.selectionEnd, next.selectionDirection]).toEqual([
    4,
    7,
    "backward",
  ]);
});

test("an active issue editor stays mounted only for the same question", () => {
  const question = (id: string, draft: string) =>
    `<div class="issue-pending"><form id="question-${id}" data-question-answer="${id}"><textarea name="answer">${draft}</textarea></form></div>`;
  const options = { markupKey: 1 };
  renderMarkup(root, question("a", ""), options);
  const input = field<HTMLTextAreaElement>("textarea");
  input.focus();
  input.value = "keep typing";
  input.setSelectionRange(1, 5, "backward");
  renderMarkup(root, "<p>Updated</p>" + question("a", input.value), options);
  expect(field("textarea")).toBe(input);
  expect(window.document.activeElement as unknown).toBe(input);
  expect([input.selectionStart, input.selectionEnd, input.selectionDirection]).toEqual([
    1,
    5,
    "backward",
  ]);
  renderMarkup(root, question("b", ""), options);
  expect(field("textarea")).not.toBe(input);
  expect(field<HTMLTextAreaElement>("textarea").value).toBe("");
});

test("a changed draft default clears the old reply even on a retained editor", () => {
  const options = { markupKey: 1 };
  renderMarkup(root, '<textarea id="reply">draft</textarea>', options);
  const input = field<HTMLTextAreaElement>("textarea");
  input.focus();
  input.value = "old draft";
  renderMarkup(root, '<textarea id="reply"></textarea>', options);
  expect(field<HTMLTextAreaElement>("textarea").value).toBe("");
});

test("a named field inside an identified form keeps what was typed", () => {
  renderMarkup(root, '<form data-settings="merge"><input name="labels" value="a"></form>');
  field<HTMLInputElement>('[name="labels"]').value = "a, b";
  renderMarkup(
    root,
    '<form data-settings="merge"><b>Saved</b><input name="labels" value="a"></form>',
  );
  expect(field<HTMLInputElement>('[name="labels"]').value).toBe("a, b");
});

test("a field whose markup default changed takes the new default", () => {
  renderMarkup(root, '<input id="model" value="sonnet">');
  const model = field<HTMLInputElement>("#model");
  model.focus();
  model.value = "opus";
  renderMarkup(root, '<input id="model" value="haiku">');
  expect(field<HTMLInputElement>("#model").value).toBe("haiku");
  expect(window.document.activeElement as unknown).toBe(field("#model"));
});

test("an untouched, unfocused field takes the new markup", () => {
  renderMarkup(root, '<input id="name" value="old">');
  renderMarkup(root, '<input id="name" value="new">');
  expect(field<HTMLInputElement>("#name").value).toBe("new");
});

test("a field without identity is left alone", () => {
  renderMarkup(root, '<input name="loose" value="x"><input value="y">');
  field<HTMLInputElement>('[name="loose"]').value = "typed";
  field<HTMLInputElement>('[value="y"]').value = "typed";
  renderMarkup(root, '<input name="loose" value="x"><input value="y">');
  expect(field<HTMLInputElement>('[name="loose"]').value).toBe("x");
  expect(field<HTMLInputElement>('[value="y"]').value).toBe("y");
});

test("a focused field whose default follows the draft keeps its caret", () => {
  renderMarkup(root, '<form data-question-answer="q1"><textarea name="answer"></textarea></form>');
  const answer = field<HTMLTextAreaElement>('[name="answer"]');
  answer.focus();
  answer.value = "hello world";
  answer.setSelectionRange(5, 5);
  renderMarkup(
    root,
    '<form data-question-answer="q1"><textarea name="answer">hello world</textarea></form>',
  );
  const next = field<HTMLTextAreaElement>('[name="answer"]');
  expect(window.document.activeElement as unknown).toBe(next);
  expect([next.value, next.selectionStart, next.selectionEnd]).toEqual(["hello world", 5, 5]);
});

test("fields that share an identity are left alone", () => {
  const forms = '<form data-account-token><input name="token"></form>'.repeat(2);
  renderMarkup(root, forms);
  const second = root.querySelectorAll<HTMLInputElement>('[name="token"]')[1]!;
  second.focus();
  second.value = "secret";
  renderMarkup(root, forms);
  const fields = [...root.querySelectorAll<HTMLInputElement>('[name="token"]')];
  expect(fields.map((input) => input.value)).toEqual(["", ""]);
  expect(fields).not.toContain(window.document.activeElement as unknown as HTMLInputElement);
});

test("account forms keyed by account keep each account's typed token", () => {
  const forms = ["A1", "A2"]
    .map((id) => `<form data-account-token="${id}"><input name="token"></form>`)
    .join("");
  renderMarkup(root, forms);
  const second = root.querySelectorAll<HTMLInputElement>('[name="token"]')[1]!;
  second.focus();
  second.value = "secret";
  renderMarkup(root, forms);
  const fields = [...root.querySelectorAll<HTMLInputElement>('[name="token"]')];
  expect(fields.map((input) => input.value)).toEqual(["", "secret"]);
  expect(window.document.activeElement as unknown).toBe(fields[1]);
});

test("a section rendered directly lets a failure and its retry span the row", () => {
  const section = window.document.createElement("section") as unknown as HTMLElement;
  section.className = "settings-section";
  window.document.body.append(
    section as unknown as Parameters<typeof window.document.body.append>[0],
  );
  renderMarkup(
    section,
    '<p role="alert">GitHub setup could not be checked.</p><button class="btn" type="button">Try again</button>',
  );
  const layout = section.firstElementChild!.className.split(/\s+/);
  expect(layout).toContain("lg:grid-cols-[16rem_minmax(0,1fr)]");
  expect(layout).toContain("[&>p]:col-span-full");
  expect(layout).toContain("[&>button]:col-span-full");
  expect(layout).toContain("[&>button]:justify-self-start");
  expect(section.querySelector("p + button")?.textContent).toBe("Try again");
});

test("an identified disclosure stays open with its summary focused, and an invalid field opens it", () => {
  const html =
    '<details id="add"><summary>Add</summary><form><details id="more"><summary>More</summary><input id="n" type="number" min="1"></details></form></details><details><summary>Help</summary></details>';
  renderMarkup(root, html);
  field<HTMLDetailsElement>("#add").open = true;
  field<HTMLDetailsElement>("details:not([id])").open = true;
  field<HTMLElement>("#add > summary").focus();
  renderMarkup(root, html);
  expect(field<HTMLDetailsElement>("#add").open).toBe(true);
  expect(field<HTMLDetailsElement>("details:not([id])").open).toBe(false);
  expect(window.document.activeElement as unknown).toBe(field("#add > summary"));
  field<HTMLDetailsElement>("#add").open = false;
  field("#n").dispatchEvent(new window.Event("invalid") as unknown as Event);
  expect(field<HTMLDetailsElement>("#more").open).toBe(true);
  expect(field<HTMLDetailsElement>("#add").open).toBe(true);
});

test("a focused select or checkbox keeps focus across a re-render", () => {
  const html = (time: string) =>
    `<p>${time}</p><form id="add"><select id="event"><option>a</option></select><input type="checkbox" name="agent" value="claude"><input type="checkbox" name="agent" value="codex"></form>`;
  renderMarkup(root, html("1 min ago"));
  field<HTMLElement>("#event").focus();
  renderMarkup(root, html("2 min ago"));
  expect(window.document.activeElement as unknown).toBe(field("#event"));
  field<HTMLElement>('[value="codex"]').focus();
  renderMarkup(root, html("3 min ago"));
  expect(window.document.activeElement as unknown).toBe(field('[value="codex"]'));
});
