import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { fullStatusFixture, mergeQueueOf } from "../../test/fixtures";
import { renderMergeQueue } from "./merge-queue";
import { mergeQueueShortcut, mergeRows, toggleMergeRow } from "./merge-queue-rows";

const document = globalThis.document;

beforeEach(() => {
  Reflect.set(globalThis, "document", new Window().document);
  paint();
});

afterEach(() => {
  mergeRows.selected = null;
  mergeRows.opened.clear();
  Reflect.set(globalThis, "document", document);
});

function paint() {
  const queue = mergeQueueOf(fullStatusFixture());
  globalThis.document.body.innerHTML = renderMergeQueue(queue, {
    filter: "all",
    userId: null,
    ...mergeRows,
  });
}

const press = (key: string) => mergeQueueShortcut(key, paint, () => refreshed++);
const selected = () =>
  globalThis.document.querySelector<HTMLElement>('[data-selected="true"]')?.dataset.mergeRow;
const expanded = () =>
  globalThis.document
    .querySelector('[data-merge-item="ENG-101"] [aria-expanded]')
    ?.getAttribute("aria-expanded");
let refreshed = 0;

test("j and k move the selection through waiting and finished rows and stop at both ends", () => {
  expect(selected()).toBe("ENG-101");
  expect(press("j")).toBe(true);
  expect(selected()).toBe("ENG-99");
  expect(globalThis.document.activeElement?.id).toBe("merge-toggle-ENG-99");
  expect(press("j")).toBe(true);
  expect(selected()).toBe("ENG-99");
  press("k");
  press("k");
  expect(selected()).toBe("ENG-101");
  expect(globalThis.document.activeElement?.id).toBe("merge-toggle-ENG-101");
});

test("Enter opens and closes the selected row, and leaves a focused control to the browser", () => {
  globalThis.document.addEventListener("click", (event) => {
    toggleMergeRow((event.target as Element).closest('[data-action="merge-expand"]')!);
    paint();
  });
  expect(expanded()).toBe("true");
  expect(press("Enter")).toBe(true);
  expect(expanded()).toBe("false");
  expect(press("Enter")).toBe(true);
  expect(expanded()).toBe("true");
  globalThis.document.querySelector<HTMLElement>(".ds-tab")!.focus();
  expect(press("Enter")).toBe(false);
  expect(expanded()).toBe("true");
});

test("o opens the pull request of the selected row and r reads the queue again", () => {
  const opened: string[] = [];
  globalThis.document.addEventListener("click", (event) => {
    event.preventDefault();
    opened.push((event.target as HTMLAnchorElement).href);
  });
  expect(press("o")).toBe(true);
  expect(opened).toEqual(["https://github.com/acme/platform/pull/479"]);
  expect(press("r")).toBe(true);
  expect(refreshed).toBe(1);
  expect(press("x")).toBe(false);
});

test("the keys do nothing on another page", () => {
  globalThis.document.body.innerHTML = "<main></main>";
  for (const key of ["j", "k", "Enter", "o", "r"]) expect(press(key)).toBe(false);
});
