import { journalCaught } from "../journal";
import { clearAllTextDrafts } from "./draft-store";
import { readCsrfToken } from "./csrf";
import { splitDecisionWord } from "./issue-split";
import {
  questionAnswerLocked,
  setQuestionAnswerDraft,
  setQuestionAnswerSent,
  setQuestionAnswerStatus,
  setQuestionChoice,
} from "./question-answer";

function formKey(form: HTMLFormElement): string | undefined {
  return form.dataset["questionAnswer"] ?? form.dataset["questionGroup"];
}

function questionFormReady(form: HTMLFormElement): boolean {
  const sets = [
    ...form.querySelectorAll<HTMLFieldSetElement>("fieldset[data-question]:not([disabled])"),
  ];
  const answeredSet = (set: HTMLFieldSetElement) =>
    !!set.querySelector<HTMLInputElement>("input:checked")?.value ||
    (set.querySelector("textarea")?.value.trim() ?? "") !== "";
  if (form.dataset["questionGroup"] !== undefined)
    return sets.length > 0 && sets.every(answeredSet);
  const text = form.querySelector<HTMLTextAreaElement>('textarea[name="answer"]')?.value ?? "";
  return sets.some(answeredSet) || text.trim() !== "";
}

function syncSend(form: HTMLFormElement): void {
  if (!form.classList.contains("issue-ask")) return;
  const key = formKey(form);
  const send = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!send || !key) return;
  send.disabled = questionAnswerLocked(key) || !questionFormReady(form);
}

export function rememberQuestionAnswerDraft(target: EventTarget | null): void {
  if (!(target instanceof HTMLTextAreaElement) && !(target instanceof HTMLInputElement)) return;
  const form = target.closest<HTMLFormElement>("[data-question-answer], [data-question-group]");
  const key = form ? formKey(form) : undefined;
  if (!form || !key) return;
  if (target instanceof HTMLInputElement) {
    if (target.type !== "radio" || !target.checked) return;
    const question = target.closest<HTMLElement>("fieldset[data-question]")?.dataset["question"];
    if (question) setQuestionChoice(question, target.value);
    if (form.dataset["questionGroup"] === undefined) {
      const context = form.querySelector<HTMLDetailsElement>(".issue-ask-context");
      const input = context?.querySelector("textarea");
      if (context && input) {
        const custom = target.hasAttribute("data-custom-answer");
        context.open = custom || input.value !== "";
        input.placeholder = custom ? "Type your answer…" : "Add context for the agent (optional)…";
        input.setAttribute("aria-label", custom ? "Your answer" : "Context for the agent");
      }
    }
  } else {
    const picked = form.querySelector<HTMLInputElement>('input[type="radio"]:checked');
    if (picked && form.dataset["questionAnswer"]) setQuestionChoice(key, picked.value);
    setQuestionAnswerDraft(target.dataset["questionDraft"] ?? key, target.value);
  }
  syncSend(form);
}

function setControls(form: HTMLFormElement, disabled: boolean): void {
  for (const control of form.querySelectorAll<
    HTMLButtonElement | HTMLTextAreaElement | HTMLInputElement | HTMLFieldSetElement
  >("button, textarea, input, fieldset"))
    control.disabled = disabled;
}

async function postAnswer(questionId: string, answer: string): Promise<void> {
  const response = await fetch("/api/questions/answer", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
    body: JSON.stringify({ questionId, answer }),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401) clearAllTextDrafts();
    throw new Error(
      typeof body === "object" && body && "error" in body && typeof body.error === "string"
        ? body.error
        : "The answer was not sent. Refresh and try again.",
    );
  }
}

function joined(...parts: string[]): string {
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n\n");
}

/* Why: Several questions in one form: each open question's choice or typed answer, with the shared context added, sent one by one. A sent answer stays locked, so a retry sends only the rest. */
function submitQuestionGroup(form: HTMLFormElement, reload: () => Promise<void>): void {
  const key = form.dataset["questionGroup"]!;
  const status = form.querySelector("[role=status]");
  const show = (message: string, lock: boolean) => {
    setQuestionAnswerStatus(key, message, lock);
    if (status) status.textContent = message;
  };
  if (questionAnswerLocked(key)) return;
  const context = form.querySelector<HTMLTextAreaElement>('textarea[name="answer"]')?.value ?? "";
  const answers = [...form.querySelectorAll<HTMLFieldSetElement>("fieldset[data-question]")]
    .map((set) => ({
      id: set.dataset["question"] ?? "",
      answer: joined(
        set.querySelector<HTMLInputElement>("input:checked")?.value ||
          set.querySelector("textarea")?.value ||
          "",
        context,
      ),
      picked:
        !!set.querySelector<HTMLInputElement>("input:checked")?.value ||
        (set.querySelector("textarea")?.value.trim() ?? "") !== "",
    }))
    .filter((entry) => entry.id !== "" && !questionAnswerLocked(entry.id));
  if (answers.length === 0 || answers.some((entry) => !entry.picked)) {
    show("Answer every question.", false);
    return;
  }
  if (context !== "") setQuestionAnswerDraft(key, context);
  for (const set of form.querySelectorAll<HTMLFieldSetElement>("fieldset[data-question]")) {
    const id = set.dataset["question"] ?? "";
    const typed = set.querySelector<HTMLTextAreaElement>("textarea")?.value ?? "";
    if (id && typed !== "") setQuestionAnswerDraft(id, typed);
  }
  setControls(form, true);
  show("Sending…", true);
  void (async () => {
    const failed: string[] = [];
    for (const { id, answer } of answers) {
      try {
        await postAnswer(id, answer);
        setQuestionAnswerDraft(id, null);
        setQuestionChoice(id, null);
        setQuestionAnswerSent(id, answer);
        setQuestionAnswerStatus(id, "Answered", true);
      } catch (error) {
        journalCaught(error, "question-answer.submit.fetch", null);
        failed.push(error instanceof Error ? error.message : "The answer was not sent.");
      }
    }
    if (failed.length === 0) {
      setQuestionAnswerDraft(key, null);
      show("Answered", true);
    } else {
      setControls(form, false);
      for (const set of form.querySelectorAll<HTMLFieldSetElement>("fieldset[data-question]"))
        set.disabled = questionAnswerLocked(set.dataset["question"] ?? "");
      const sent = answers.length - failed.length;
      show(
        `${sent} of ${answers.length} answers sent. ${failed[0]} Send again to retry the rest.`,
        false,
      );
      syncSend(form);
    }
    await reload();
  })();
}

export function discardQuestionAnswerClick(event: MouseEvent): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const button = target.closest<HTMLButtonElement>("[data-discard-question-answer]");
  const key = button?.dataset["discardQuestionAnswer"];
  if (!button || !key) return false;
  setQuestionAnswerDraft(key, null);
  const form = button.closest<HTMLFormElement>("form");
  if (form) {
    for (const area of form.querySelectorAll<HTMLTextAreaElement>("textarea")) {
      if (
        area.dataset["questionDraft"] === key ||
        area.name === `answer-${key}` ||
        (area.name === "answer" &&
          (form.dataset["questionAnswer"] === key || form.dataset["questionGroup"] === key))
      )
        area.value = "";
    }
    syncSend(form);
  }
  button.remove();
  return true;
}

export function submitQuestionAnswer(event: SubmitEvent, reload: () => Promise<void>): boolean {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return false;
  if (form.dataset["questionGroup"] !== undefined) {
    event.preventDefault();
    submitQuestionGroup(form, reload);
    return true;
  }
  if (form.dataset["questionAnswer"] === undefined) return false;
  event.preventDefault();
  const questionId = form.dataset["questionAnswer"];
  if (questionAnswerLocked(questionId)) return true;
  const status = form.querySelector("[role=status]");
  const show = (message: string, lock: boolean) => {
    setQuestionAnswerStatus(questionId, message, lock);
    if (status) status.textContent = message;
  };
  const option =
    event.submitter instanceof HTMLButtonElement && event.submitter.name === "option"
      ? event.submitter.value
      : null;
  const typed = form.querySelector<HTMLTextAreaElement>('textarea[name="answer"]')?.value ?? "";
  const picked = form.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value;
  const answer = (option ?? (picked === undefined ? typed : joined(picked, typed))).trim();
  if (answer === "") {
    show(
      form.dataset["splitFeedback"] === undefined ? "Write an answer." : "Write feedback.",
      false,
    );
    return true;
  }
  if (form.dataset["splitFeedback"] !== undefined && option === null && splitDecisionWord(answer)) {
    show("Use the buttons to decide. Feedback is a note for the agent.", false);
    return true;
  }
  if (typed !== "") setQuestionAnswerDraft(questionId, typed);
  setControls(form, true);
  show("Sending…", true);
  void (async () => {
    try {
      await postAnswer(questionId, answer);
      setQuestionAnswerDraft(questionId, null);
      setQuestionChoice(questionId, null);
      setQuestionAnswerSent(questionId, answer);
      show("Answered", true);
    } catch (error) {
      journalCaught(error, "question-answer.submit.fetch", null);
      setControls(form, false);
      show(error instanceof Error ? error.message : "The answer was not sent. Try again.", false);
      syncSend(form);
    }
    await reload();
  })();
  return true;
}
