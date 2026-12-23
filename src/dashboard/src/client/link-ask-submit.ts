import { journalCaught } from "../journal";
import { clearAllTextDrafts } from "./draft-store";
import { readCsrfToken } from "./csrf";
import { dismissClosedQuestion } from "./issue-questions";
import {
  linkAskMessage,
  linkAskLocked,
  setBypassMode,
  setBypassReason,
  setBypassSelection,
  setLinkAskDraft,
  setLinkAskStatus,
} from "./link-ask";

/** Keeps what a person typed or ticked in a link ask card across repaints. */
export function rememberLinkAskDraft(target: EventTarget | null): void {
  if (!(target instanceof HTMLTextAreaElement) && !(target instanceof HTMLInputElement)) return;
  const review = target.closest<HTMLElement>("[data-visual-review-ask]")?.dataset[
    "visualReviewAsk"
  ];
  if (review && target instanceof HTMLTextAreaElement) {
    setLinkAskDraft(review, target.value);
    return;
  }
  const form = target.closest<HTMLFormElement>("[data-link-ask]");
  const id = form?.dataset["linkAsk"];
  if (!form || !id) return;
  if (target instanceof HTMLInputElement) {
    if (target.name === "bypass-mode" && target.checked) setBypassMode(id, target.value);
    if (target.name === "check" && target.type === "checkbox") updateBypassSelection(form, id);
    return;
  }
  const checkId = target.dataset["check"];
  if (checkId !== undefined || (form.dataset["bypass"] !== undefined && target.name === "reason"))
    setBypassReason(id, checkId ?? "", target.value);
  else setLinkAskDraft(id, target.value);
}

function chosenChecks(form: HTMLFormElement): string[] {
  return [
    ...form.querySelectorAll<HTMLInputElement>('input[name="check"]:is(:checked, [type="hidden"])'),
  ].map((check) => check.value);
}

function updateBypassSelection(form: HTMLFormElement, questionId: string): void {
  const chosen = chosenChecks(form);
  setBypassSelection(questionId, chosen);
  const button = form.querySelector<HTMLButtonElement>('button[value="approve"]');
  if (button) button.disabled = chosen.length === 0 || linkAskLocked(questionId);
}

export function linkAskBody(input: {
  questionId: string;
  decision: string;
  note: string;
  rule: string | undefined;
  ruleReason: string;
  bypassing: boolean;
  bypasses: { checkId: string; reason: string }[];
}): {
  questionId: string;
  decision: string;
  note: string;
  bypasses?: { checkId: string; reason: string }[];
} {
  const { questionId, decision } = input;
  if (input.rule !== undefined) return { questionId, decision, note: input.ruleReason };
  if (input.bypassing) return { questionId, decision, note: "", bypasses: input.bypasses };
  return { questionId, decision, note: input.note };
}

function serverError(body: unknown): string | null {
  return typeof body === "object" && body && "error" in body && typeof body.error === "string"
    ? body.error
    : null;
}

/** Posts the decision with the CSRF token. Returns whether the event was a link ask form. */
export function submitLinkAsk(event: SubmitEvent, reload: () => Promise<void>): boolean {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || form.dataset["linkAsk"] === undefined) return false;
  event.preventDefault();
  const questionId = form.dataset["linkAsk"];
  if (linkAskLocked(questionId)) return true;
  const decision = event.submitter instanceof HTMLButtonElement ? event.submitter.value : "approve";
  const note = form.querySelector<HTMLTextAreaElement>('textarea[name="note"]')?.value ?? "";
  const status = form.querySelector("[role=status]");
  // A rule row's form has one reason: Approve bypasses the rule with it, Send back sends it.
  const rule = form.dataset["rule"];
  const ruleReason =
    rule === undefined
      ? ""
      : (form.querySelector<HTMLTextAreaElement>('textarea[name="reason"]')?.value.trim() ?? "");
  if (rule !== undefined && ruleReason === "") {
    const message =
      decision === "approve" ? "Write why this rule may break." : "Write what to change.";
    setLinkAskStatus(questionId, message, false);
    if (status) status.textContent = message;
    return true;
  }
  const bypassing =
    (form.dataset["bypass"] !== undefined || rule !== undefined) && decision === "approve";
  const reason =
    form.querySelector<HTMLTextAreaElement>('textarea[name="reason"]')?.value.trim() ?? "";
  const bypasses =
    rule !== undefined
      ? [{ checkId: rule, reason: ruleReason }]
      : bypassing
        ? chosenChecks(form).map((checkId) => ({ checkId, reason }))
        : [];
  if (bypassing && (bypasses.length === 0 || bypasses.some((entry) => entry.reason === ""))) {
    const message =
      bypasses.length === 0
        ? "Select a failed check to bypass."
        : "Write why the selected checks may be bypassed.";
    setLinkAskStatus(questionId, message, false);
    if (status) status.textContent = message;
    return true;
  }
  if (rule !== undefined) setBypassReason(questionId, rule, ruleReason);
  else if (bypassing) setBypassReason(questionId, "", reason);
  else setLinkAskDraft(questionId, note);
  setLinkAskStatus(questionId, "Sending…", true);
  if (status) status.textContent = "Sending…";
  void (async () => {
    try {
      const response = await fetch("/api/link-asks", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
        body: JSON.stringify(
          linkAskBody({ questionId, decision, note, rule, ruleReason, bypassing, bypasses }),
        ),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const message = serverError(body) ?? "The decision was not sent. Refresh and try again.";
        if (response.status === 401) clearAllTextDrafts();
        // A refusal keeps the typed note and locks the buttons: retrying would be refused again.
        if (response.status === 403) setLinkAskStatus(questionId, message, false, "refused");
        else setLinkAskStatus(questionId, message, false, "failed");
      } else {
        setLinkAskDraft(questionId, null);
        // Locked until the refresh drops the card, so a second press cannot send it twice.
        setLinkAskStatus(questionId, "Decision sent.", false, "sent");
      }
    } catch (error) {
      journalCaught(error, "link-ask.submit.fetch", null);
      setLinkAskStatus(
        questionId,
        error instanceof Error ? error.message : "The decision was not sent. Try again.",
        false,
        "failed",
      );
    }
    if (status) status.textContent = linkAskMessage(questionId);
    await reload();
  })();
  return true;
}

export function stopFromLinkAsk(event: MouseEvent, reload: () => Promise<void>): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const button = target.closest<HTMLButtonElement>("[data-link-ask-stop]");
  const form = button?.closest<HTMLFormElement>("[data-link-ask]");
  const itemId = button?.dataset["linkAskStop"];
  const questionId = form?.dataset["linkAsk"];
  if (!button || !itemId || !questionId) return false;
  if (linkAskLocked(questionId)) return true;
  const status = form?.querySelector("[role=status]");
  setLinkAskStatus(questionId, "Stopping…", true);
  if (status) status.textContent = "Stopping…";
  void (async () => {
    try {
      const response = await fetch("/api/link-asks", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
        body: JSON.stringify({ questionId, decision: "stop" }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(
          typeof body === "object" && body && "error" in body && typeof body.error === "string"
            ? body.error
            : "The item was not stopped. Refresh and try again.",
        );
      setLinkAskStatus(questionId, "Item stopped.", false);
    } catch (error) {
      journalCaught(error, "link-ask.stop.fetch", null);
      setLinkAskStatus(
        questionId,
        error instanceof Error ? error.message : "The item was not stopped. Try again.",
        false,
      );
    }
    if (status) status.textContent = linkAskMessage(questionId);
    await reload();
  })();
  return true;
}

/** Clears a guidance or reason draft and its matching fields when Discard draft is pressed. */
export function discardLinkAskClick(event: MouseEvent): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const button = target.closest<HTMLButtonElement>("[data-discard-link-ask]");
  const questionId = button?.dataset["discardLinkAsk"];
  if (!button || !questionId) return false;
  setLinkAskDraft(questionId, null);
  const form = button.closest<HTMLFormElement>("form");
  if (form)
    for (const area of form.querySelectorAll<HTMLTextAreaElement>("textarea")) area.value = "";
  button.remove();
  return true;
}

/** Removes a kept-reply note when its Dismiss is pressed. Returns whether the click was one. */
export function dismissClosedQuestionClick(event: MouseEvent): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const button = target.closest<HTMLButtonElement>("[data-dismiss-closed-question]");
  const questionId = button?.dataset["dismissClosedQuestion"];
  const itemId = button?.dataset["item"];
  if (!button || !questionId || !itemId) return false;
  dismissClosedQuestion(itemId, questionId);
  button.closest("[data-closed-question]")?.remove();
  return true;
}
