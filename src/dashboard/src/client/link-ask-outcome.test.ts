import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { linkAskDraft, linkAskLocked, linkAskMessage, setLinkAskDraft } from "./link-ask";
import { dismissClosedQuestionClick, submitLinkAsk } from "./link-ask-submit";

const realFetch = globalThis.fetch;
const DOM_GLOBALS = [
  "document",
  "Element",
  "HTMLFormElement",
  "HTMLButtonElement",
  "HTMLTextAreaElement",
] as const;
const saved = new Map<string, unknown>();
let window: Window;
let requests: { url: string; init: RequestInit }[];
let respond: (response: Response) => void;
let reloads: number;

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/issues/ENG-103" });
  for (const name of DOM_GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] = (window as unknown as Record<string, unknown>)[
      name
    ];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  requests = [];
  reloads = 0;
  globalThis.fetch = ((url: string, init: RequestInit) => {
    requests.push({ url, init });
    return new Promise<Response>((resolve) => (respond = resolve));
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

function card(id: string, note: string) {
  window.document.body.innerHTML = `<form data-link-ask="${id}"><textarea name="note">${note}</textarea><button type="submit" name="decision" value="continue">Keep going (+$60)</button><button type="submit" name="decision" value="split">Split the issue</button><p role="status"></p></form>`;
  setLinkAskDraft(id, note);
  const form = window.document.querySelector("form")!;
  form.addEventListener("submit", (event) => {
    submitLinkAsk(event as unknown as SubmitEvent, async () => {
      reloads++;
    });
  });
  return (value: string) =>
    form.dispatchEvent(
      new window.SubmitEvent("submit", {
        bubbles: true,
        cancelable: true,
        submitter: form.querySelector(`button[value="${value}"]`) as never,
      }),
    );
}

test("Split sends the split decision with the note, then locks the card", async () => {
  const submit = card("Q-O1", "smaller please");
  submit("split");
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toBe("/api/link-asks");
  expect(JSON.parse(requests[0]!.init.body as string)).toEqual({
    questionId: "Q-O1",
    decision: "split",
    note: "smaller please",
  });
  respond(Response.json({ ok: true }));
  await waitForReload();
  expect(linkAskMessage("Q-O1")).toBe("Decision sent.");
  expect(linkAskLocked("Q-O1")).toBe(true);
  expect(linkAskDraft("Q-O1")).toBe("");
  submit("continue");
  expect(requests).toHaveLength(1);
});

test("a refusal shows who can decide, keeps the note and locks the buttons", async () => {
  const submit = card("Q-O2", "go on");
  submit("continue");
  respond(Response.json({ error: "Only the delegator can decide." }, { status: 403 }));
  await waitForReload();
  expect(linkAskMessage("Q-O2")).toBe("Only the delegator can decide.");
  expect(linkAskLocked("Q-O2")).toBe(true);
  expect(linkAskDraft("Q-O2")).toBe("go on");
});

test("a stale decision or a failed send keeps the note and lets the person try again", async () => {
  const submit = card("Q-O3", "go on");
  submit("continue");
  respond(
    Response.json(
      { error: "This decision is no longer waiting. Refresh the issue." },
      { status: 409 },
    ),
  );
  await waitForReload();
  expect(linkAskMessage("Q-O3")).toBe("This decision is no longer waiting. Refresh the issue.");
  expect(linkAskLocked("Q-O3")).toBe(false);
  expect(linkAskDraft("Q-O3")).toBe("go on");
  submit("continue");
  respond(new Response("oops", { status: 500 }));
  await waitForReload(2);
  expect(linkAskMessage("Q-O3")).toBe("The decision was not sent. Refresh and try again.");
  expect(linkAskLocked("Q-O3")).toBe(false);
});

test("Dismiss removes the note about a reply that was not sent", () => {
  window.document.body.innerHTML =
    '<section data-closed-question="Q-O4"><button type="button" data-dismiss-closed-question="Q-O4" data-item="ENG-103">Dismiss</button></section>';
  const button = window.document.querySelector("button")!;
  const event = new window.MouseEvent("click", { bubbles: true });
  Object.defineProperty(event, "target", { value: button });
  expect(dismissClosedQuestionClick(event as unknown as MouseEvent)).toBe(true);
  expect(window.document.querySelector("[data-closed-question]")).toBeNull();
});

/** Waits until the submit handler reloaded the page `count` times in total. */
async function waitForReload(count = 1): Promise<void> {
  await waitFor(() => reloads >= count, { what: `reload ${count}` });
}
