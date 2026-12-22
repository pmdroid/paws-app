import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { StatusWorkRelations } from "../contract";
import {
  clearIssueRelationsDraft,
  renderIssueRelations,
  setIssueRelationsNote,
} from "./issue-relations";
import { createIssueRelations } from "./issue-relations-submit";
import { waitFor } from "../../../../test/wait-for";

const GLOBALS = [
  "document",
  "HTMLFormElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLButtonElement",
];
const saved = new Map<string, unknown>();
let window: Window;
let realFetch: typeof fetch;

beforeEach(() => {
  realFetch = globalThis.fetch;
  window = new Window({ url: "http://127.0.0.1:8787/issues/PAWS-1" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] = (window as unknown as Record<string, unknown>)[
      name
    ];
  }
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of GLOBALS) (globalThis as Record<string, unknown>)[name] = saved.get(name);
  clearIssueRelationsDraft("PAWS-1");
  setIssueRelationsNote("PAWS-1", "");
  window.close();
});

const relations: StatusWorkRelations = {
  version: 3,
  dependsOn: ["PAWS-2"],
  parentKey: null,
  parentManaged: false,
  readiness: "blocked",
  blocking: ["PAWS-2"],
  canEdit: true,
  reason: null,
};

test("a refusal after polling repaints the editor reaches the visible form and keeps the draft", async () => {
  let resolveFetch!: (response: Response) => void;
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    })) as unknown as typeof fetch;
  let reloads = 0;
  const relationsUi = createIssueRelations(async () => {
    reloads += 1;
  });
  window.document.head.innerHTML = '<meta name="paws-csrf" content="csrf">';
  const paint = () => {
    window.document.body.innerHTML = renderIssueRelations("PAWS-1", relations);
    relationsUi.mount(window.document.querySelector("#issue-relations") as unknown as HTMLElement);
  };
  paint();
  const form = window.document.querySelector("form")!;
  const textarea = form.querySelector("textarea")!;
  textarea.value = "PAWS-3";
  textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await Promise.resolve();

  paint();
  const visible = window.document.querySelector("form")!;
  expect(visible.querySelector("textarea")!.value).toBe("PAWS-3");
  resolveFetch(Response.json({ error: "These blockers would make a cycle." }, { status: 409 }));
  await waitFor(
    () =>
      window.document.querySelector("[data-relations-status]")?.textContent ===
      "These blockers would make a cycle.",
  );
  const button = window.document.querySelector(
    'button[type="submit"]',
  ) as unknown as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  expect(button.textContent).toBe("Save relationships");
  expect(visible.querySelector("textarea")!.value).toBe("PAWS-3");
  expect(reloads).toBe(0);
});

test("a managed parent is read-only while blockers remain editable", () => {
  window.document.body.innerHTML = renderIssueRelations("PAWS-1", {
    ...relations,
    parentKey: "PAWS-2",
    parentManaged: true,
  });
  const parent = window.document.querySelector(
    "#issue-relations-parent",
  ) as unknown as HTMLInputElement;
  const blockers = window.document.querySelector(
    "#issue-relations-blockers",
  ) as unknown as HTMLTextAreaElement;
  const save = window.document.querySelector(
    'button[type="submit"]',
  ) as unknown as HTMLButtonElement;
  expect(parent.disabled).toBe(true);
  expect(parent.value).toBe("PAWS-2");
  expect(blockers.disabled).toBe(false);
  expect(save.disabled).toBe(false);
  expect(window.document.body.textContent).toContain("The plan split controls this parent.");
});

test("a successful save updates the mounted version before newer edits can submit", async () => {
  let resolveFetch!: (response: Response) => void;
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    })) as unknown as typeof fetch;
  let reloads = 0;
  const relationsUi = createIssueRelations(async () => {
    reloads += 1;
  });
  window.document.body.innerHTML = renderIssueRelations("PAWS-1", relations);
  const root = window.document.querySelector("#issue-relations") as unknown as HTMLElement;
  relationsUi.mount(root);
  const form = window.document.querySelector("form")!;
  const textarea = form.querySelector("textarea")!;
  textarea.value = "PAWS-3";
  textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await Promise.resolve();
  textarea.value = "PAWS-4";
  textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  resolveFetch(Response.json({ version: 4 }));
  await waitFor(() => root.dataset["version"] === "4");
  await waitFor(() => reloads === 1);
  expect(root.dataset["version"]).toBe("4");
  expect(window.document.querySelector("[data-relations-status]")?.textContent).toBe(
    "Saved. Your newer edits were kept.",
  );
  expect(textarea.value).toBe("PAWS-4");
});
