import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { StatusQuestion, StatusSplit } from "../contract";
import { openSplitFeedback, splitCard } from "./issue-split";
import { syncSplitFeedback } from "./issue-split-feedback";

const DOM_GLOBALS = ["document", "HTMLFormElement", "HTMLButtonElement", "HTMLTextAreaElement"];
const saved = new Map<string, unknown>();
let window: Window;

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/issues/ENG-102" });
  for (const name of DOM_GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] = (window as unknown as Record<string, unknown>)[
      name
    ];
  }
});

afterEach(() => {
  for (const name of DOM_GLOBALS) (globalThis as Record<string, unknown>)[name] = saved.get(name);
  window.close();
});

const split: StatusSplit = {
  id: "split-sync",
  status: "asked",
  questionId: "q-sync",
  stale: false,
  revision: 1,
  proposedAt: "2026-12-21T10:00:00.000Z",
  filedAt: null,
  closedAt: null,
  drafts: [{ title: "Move the reader", acceptance: ["It works."], waitsFor: [] }],
  children: [],
};

const question: StatusQuestion = {
  id: "q-sync",
  itemId: "ENG-102",
  runId: null,
  title: "The agent proposes splitting ENG-102",
  body: "",
  context: "",
  kind: "decision",
  urgency: "blocking",
  options: ["Split into 1 sub-issue", "Keep as one issue"],
  recommendedOption: null,
  askedAt: "2026-12-21T10:00:00.000Z",
  claimedBy: null,
  links: [],
  answerable: true,
};

test("Send feedback stays disabled until the feedback field holds text", () => {
  openSplitFeedback("q-sync", true);
  window.document.body.innerHTML = splitCard({
    split,
    identifier: "ENG-102",
    question,
    linear: true,
  });
  const field = window.document.querySelector("textarea")!;
  const send = window.document.querySelector("[data-split-send]") as unknown as HTMLButtonElement;
  expect(send.disabled).toBe(true);
  field.value = "Keep the writer with the reader.";
  syncSplitFeedback(field as unknown as EventTarget);
  expect(send.disabled).toBe(false);
  field.value = "  ";
  syncSplitFeedback(field as unknown as EventTarget);
  expect(send.disabled).toBe(true);
});
