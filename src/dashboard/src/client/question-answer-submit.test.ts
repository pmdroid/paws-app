import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { questionAnswerLocked, questionAnswerMessage } from "./question-answer";
import { submitQuestionAnswer } from "./question-answer-submit";

const realFetch = globalThis.fetch;
const DOM_GLOBALS = [
  "document",
  "HTMLFormElement",
  "HTMLButtonElement",
  "HTMLTextAreaElement",
] as const;
const saved = new Map<string, unknown>();
let window: Window;
let requests: { url: string; init: RequestInit }[];
let respond: ((response: Response) => void) | null;
let reloads: number;

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/questions/Q-1" });
  for (const name of DOM_GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] = (window as unknown as Record<string, unknown>)[
      name
    ];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  requests = [];
  reloads = 0;
  respond = null;
  globalThis.fetch = ((url: string, init: RequestInit) => {
    requests.push({ url, init });
    return new Promise<Response>((resolve) => (respond = resolve));
  }) as unknown as typeof fetch;
});

// The answer state lives in the question-answer module for the page's lifetime, so a request
// a test leaves open is answered here and each test sees its reload before the next one runs.
afterEach(async () => {
  respond?.(Response.json({ ok: true }));
  await waitFor(() => reloads === requests.length, { what: "every sent answer to reload" });
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const reloaded = (count: number) => waitFor(() => reloads === count, { what: `${count} reload` });

// The module keeps each question's status and lock for the page's lifetime, and bun's
// --rerun-each keeps imported modules loaded, so every card gets a question id of its own.
function card(name: string) {
  const id = `${name}-${crypto.randomUUID()}`;
  window.document.body.innerHTML = `<form data-question-answer="${id}"><button type="submit" name="option" value="24 hours">24 hours</button><textarea name="answer"></textarea><button type="submit" data-free>Answer</button><p role="status"></p></form>`;
  const form = window.document.querySelector("form")!;
  form.addEventListener("submit", (event) => {
    submitQuestionAnswer(event as unknown as SubmitEvent, async () => {
      reloads++;
    });
  });
  const submit = (submitter: unknown) =>
    form.dispatchEvent(
      new window.SubmitEvent("submit", {
        bubbles: true,
        cancelable: true,
        submitter: submitter as never,
      }),
    );
  return { id, form, submit };
}

test("an option posts its text with the CSRF header, then shows Answered and reloads", async () => {
  const { id, form, submit } = card("Q-1");
  submit(form.querySelector('button[name="option"]')!);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toBe("/api/questions/answer");
  expect(requests[0]!.init.method).toBe("POST");
  expect((requests[0]!.init.headers as Record<string, string>)["x-paws-csrf"]).toBe("token-1");
  expect(JSON.parse(requests[0]!.init.body as string)).toEqual({
    questionId: id,
    answer: "24 hours",
  });
  respond!(Response.json({ ok: true }));
  await reloaded(1);
  expect(form.querySelector("[role=status]")!.textContent).toBe("Answered");
  expect(reloads).toBe(1);
});

test("the typed answer posts trimmed, and an empty one is not sent", async () => {
  const { id, form, submit } = card("Q-2");
  submit(form.querySelector("[data-free]")!);
  expect(requests).toHaveLength(0);
  expect(questionAnswerMessage(id)).toBe("Write an answer.");
  form.querySelector("textarea")!.value = "  Use 24 hours  ";
  submit(form.querySelector("[data-free]")!);
  expect(JSON.parse(requests[0]!.init.body as string)).toEqual({
    questionId: id,
    answer: "Use 24 hours",
  });
});

test("a 409 shows the server's error and enables the controls again", async () => {
  const { id, form, submit } = card("Q-3");
  submit(form.querySelector('button[name="option"]')!);
  respond!(Response.json({ error: "This question is no longer waiting" }, { status: 409 }));
  await reloaded(1);
  expect(form.querySelector("[role=status]")!.textContent).toBe(
    "This question is no longer waiting",
  );
  expect(questionAnswerLocked(id)).toBe(false);
  expect(
    [...form.querySelectorAll("button, textarea")].every(
      (c) => !(c as never as HTMLButtonElement).disabled,
    ),
  ).toBe(true);
  expect(reloads).toBe(1);
});

test("the controls stay disabled while the request is pending, so nothing submits twice", async () => {
  const { id, form, submit } = card("Q-4");
  submit(form.querySelector('button[name="option"]')!);
  const controls = [...form.querySelectorAll("button, textarea")] as unknown as HTMLButtonElement[];
  expect(controls.every((control) => control.disabled)).toBe(true);
  expect(questionAnswerLocked(id)).toBe(true);
  submit(form.querySelector("[data-free]")!);
  expect(requests).toHaveLength(1);
  respond!(Response.json({ ok: true }));
  await reloaded(1);
});

test("split feedback that reads as a decision is held back; buttons and notes go through", async () => {
  const { id, form, submit } = card("Q-split");
  form.setAttribute("data-split-feedback", "");
  form.querySelector("textarea")!.value = "approve";
  submit(form.querySelector("[data-free]")!);
  expect(requests).toHaveLength(0);
  expect(questionAnswerMessage(id)).toBe(
    "Use the buttons to decide. Feedback is a note for the agent.",
  );
  form.querySelector("textarea")!.value = "Fold the writer into the reader";
  submit(form.querySelector("[data-free]")!);
  expect(JSON.parse(requests[0]!.init.body as string)).toEqual({
    questionId: id,
    answer: "Fold the writer into the reader",
  });
});
