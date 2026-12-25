import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { questionAnswerLocked, questionAnswerMessage, questionChoice } from "./question-answer";
import { rememberQuestionAnswerDraft, submitQuestionAnswer } from "./question-answer-submit";

const realFetch = globalThis.fetch;
const DOM_GLOBALS = [
  "document",
  "HTMLFormElement",
  "HTMLButtonElement",
  "HTMLTextAreaElement",
  "HTMLInputElement",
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

// Why: The answer state lives in the question-answer module for the page's lifetime, so a request a test leaves open is answered here and each test sees its reload before the next one runs.
afterEach(async () => {
  respond?.(Response.json({ ok: true }));
  await waitFor(() => reloads === requests.length, { what: "every sent answer to reload" });
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const reloaded = (count: number) => waitFor(() => reloads === count, { what: `${count} reload` });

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

test("choosing Other opens an answer field and sends only the typed reply", () => {
  const { id, form, submit } = card("Q-other");
  form.classList.add("issue-ask");
  form.innerHTML = `<fieldset data-question="${id}"><input type="radio" name="option" value="CSV" checked><input type="radio" name="option" value="" data-custom-answer></fieldset><details class="issue-ask-context"><summary>Add context</summary><textarea name="answer"></textarea></details><button type="submit">Submit answer</button>`;
  const custom = form.querySelector("[data-custom-answer]") as unknown as HTMLInputElement;
  const send = form.querySelector("button")!;
  const typed = form.querySelector("textarea") as unknown as HTMLTextAreaElement;
  custom.checked = true;
  rememberQuestionAnswerDraft(custom);
  expect(form.querySelector("details")!.open).toBe(true);
  expect(typed.placeholder).toBe("Type your answer…");
  expect(send.disabled).toBe(true);
  typed.value = "Use YAML";
  rememberQuestionAnswerDraft(typed);
  expect(send.disabled).toBe(false);
  submit(send);
  expect(JSON.parse(requests[0]!.init.body as string)).toEqual({
    questionId: id,
    answer: "Use YAML",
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

function group(name: string) {
  const a = `${name}-a-${crypto.randomUUID()}`;
  const b = `${name}-b-${crypto.randomUUID()}`;
  window.document.body.innerHTML = `<form class="issue-ask question-answer" data-question-group="${a} ${b}"><fieldset data-question="${a}"><legend>1. Case?</legend><label><input type="radio" name="option-${a}" value="Match case exactly">Match case exactly</label><label><input type="radio" name="option-${a}" value="Ignore case">Ignore case</label></fieldset><fieldset data-question="${b}"><legend>2. Bucket?</legend><textarea name="answer-${b}" data-question-draft="${b}"></textarea></fieldset><div class="issue-ask-box"><textarea name="answer"></textarea><button class="btn primary" type="submit" disabled="">Reply and resume</button></div><small role="status"></small></form>`;
  const form = window.document.querySelector("form")!;
  form.addEventListener("submit", (event) => {
    submitQuestionAnswer(event as unknown as SubmitEvent, async () => {
      reloads = requests.length;
    });
  });
  const send = form.querySelector('button[type="submit"]') as unknown as HTMLButtonElement;
  const submit = () =>
    form.dispatchEvent(
      new window.SubmitEvent("submit", {
        bubbles: true,
        cancelable: true,
        submitter: send as never,
      }),
    );
  return { a, b, form, send, submit };
}

test("a group's Reply and resume enables once every question has an answer", () => {
  const { a, form, send } = group("Q-G1");
  const radio = form.querySelector('input[value="Ignore case"]') as unknown as HTMLInputElement;
  radio.checked = true;
  rememberQuestionAnswerDraft(radio);
  expect(questionChoice(a)).toBe("Ignore case");
  expect(send.disabled).toBe(true);
  const typed = form.querySelector("fieldset textarea") as unknown as HTMLTextAreaElement;
  typed.value = "uploads";
  rememberQuestionAnswerDraft(typed);
  expect(send.disabled).toBe(false);
});

test("a group sends each answer with the shared context, one by one, through the answer route", async () => {
  const { a, b, form, submit } = group("Q-G2");
  (form.querySelector('input[value="Ignore case"]') as unknown as HTMLInputElement).checked = true;
  (form.querySelector("fieldset textarea") as unknown as HTMLTextAreaElement).value = "uploads";
  (form.querySelector('textarea[name="answer"]') as unknown as HTMLTextAreaElement).value =
    "Tests first.";
  submit();
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0]!.init.body as string)).toEqual({
    questionId: a,
    answer: "Ignore case\n\nTests first.",
  });
  respond!(Response.json({ ok: true }));
  await waitFor(() => requests.length === 2, { what: "the second answer" });
  expect(requests[1]!.url).toBe("/api/questions/answer");
  expect(JSON.parse(requests[1]!.init.body as string)).toEqual({
    questionId: b,
    answer: "uploads\n\nTests first.",
  });
  respond!(Response.json({ ok: true }));
  await reloaded(2);
  expect(form.querySelector("[role=status]")!.textContent).toBe("Answered");
  expect(questionAnswerLocked(a) && questionAnswerLocked(b)).toBe(true);
});

test("a group with an unanswered question sends nothing", () => {
  const { form, submit } = group("Q-G3");
  (form.querySelector('input[value="Ignore case"]') as unknown as HTMLInputElement).checked = true;
  submit();
  expect(requests).toHaveLength(0);
  expect(form.querySelector("[role=status]")!.textContent).toBe("Answer every question.");
});

test("a failed answer in a group keeps the rest to retry and never resends a sent one", async () => {
  const { a, b, form, submit } = group("Q-G4");
  (form.querySelector('input[value="Ignore case"]') as unknown as HTMLInputElement).checked = true;
  (form.querySelector("fieldset textarea") as unknown as HTMLTextAreaElement).value = "uploads";
  submit();
  respond!(Response.json({ ok: true }));
  await waitFor(() => requests.length === 2, { what: "the second answer" });
  respond!(Response.json({ error: "You cannot answer this question." }, { status: 403 }));
  await reloaded(2);
  expect(form.querySelector("[role=status]")!.textContent).toBe(
    "1 of 2 answers sent. You cannot answer this question. Send again to retry the rest.",
  );
  expect(questionAnswerLocked(a)).toBe(true);
  expect(questionAnswerLocked(b)).toBe(false);
  expect(
    (form.querySelector(`fieldset[data-question="${a}"]`) as unknown as HTMLFieldSetElement)
      .disabled,
  ).toBe(true);
  submit();
  expect(requests).toHaveLength(3);
  expect(JSON.parse(requests[2]!.init.body as string).questionId).toBe(b);
  respond!(Response.json({ ok: true }));
  await reloaded(3);
});
