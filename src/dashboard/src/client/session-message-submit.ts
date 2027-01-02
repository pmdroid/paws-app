import { journalCaught } from "../journal";
import { clearAllTextDrafts } from "./draft-store";
import { readCsrfToken } from "./csrf";
import {
  sessionMessageSending,
  setSessionMessageDraft,
  setSessionMessageStatus,
} from "./session-message";

export function rememberSessionMessageDraft(target: EventTarget | null): void {
  if (!(target instanceof HTMLTextAreaElement)) return;
  const form = target.closest<HTMLFormElement>("[data-session-message]");
  const id = form?.dataset["sessionMessage"];
  if (!id) return;
  setSessionMessageDraft(id, target.value);
  // Invariant: The issue page's steer form keeps Send off until there is something to send.
  const send = form?.querySelector<HTMLButtonElement>("button[data-steer-send]");
  if (send && !sessionMessageSending(id)) send.disabled = target.value.trim() === "";
  const status = form?.querySelector("[role=status]");
  if (send && status?.textContent && !sessionMessageSending(id)) {
    status.textContent = "";
    setSessionMessageStatus(id, "", false);
  }
}

export function steerShortcut(event: KeyboardEvent): boolean {
  const target = event.target;
  if (event.key !== "Enter" || event.isComposing || event.shiftKey || event.altKey) return false;
  if (!(target instanceof HTMLTextAreaElement)) return false;
  const form = target.closest<HTMLFormElement>("form[data-steer]");
  if (!event.ctrlKey && !event.metaKey && !form?.closest(".issue-conversation")) return false;
  const send = form?.querySelector<HTMLButtonElement>("button[data-steer-send]");
  if (!form || !send) return false;
  event.preventDefault();
  if (!send.disabled) form.requestSubmit(send);
  return true;
}

export function discardSessionMessageClick(event: MouseEvent): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const button = target.closest<HTMLButtonElement>("[data-discard-session-message]");
  const itemId = button?.dataset["discardSessionMessage"];
  if (!button || !itemId) return false;
  setSessionMessageDraft(itemId, null);
  const form = button.closest<HTMLFormElement>("form");
  const area = form?.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
  if (area) area.value = "";
  const send = form?.querySelector<HTMLButtonElement>("button[data-steer-send]");
  if (send && !sessionMessageSending(itemId)) send.disabled = true;
  button.remove();
  return true;
}

export function submitSessionMessage(event: SubmitEvent, reload: () => Promise<void>): boolean {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || form.dataset["sessionMessage"] === undefined)
    return false;
  event.preventDefault();
  const itemId = form.dataset["sessionMessage"];
  if (sessionMessageSending(itemId)) return true;
  const status = form.querySelector("[role=status]");
  const show = (message: string, busy: boolean) => {
    setSessionMessageStatus(itemId, message, busy);
    if (status) status.textContent = message;
  };
  const area = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
  const message = area?.value.trim() ?? "";
  if (message === "") {
    show("Write a message.", false);
    return true;
  }
  const startFresh =
    event.submitter instanceof HTMLButtonElement && event.submitter.value === "fresh";
  setSessionMessageDraft(itemId, message);
  const controls = form.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>(
    "button, textarea",
  );
  for (const control of controls) control.disabled = true;
  show("Sending…", true);
  void (async () => {
    try {
      const response = await fetch("/api/session/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
        body: JSON.stringify({
          itemId,
          message,
          requestId: crypto.randomUUID(),
          ...(startFresh ? { startFresh: true } : {}),
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 401) clearAllTextDrafts();
      }
      if (!response.ok)
        throw new Error(
          typeof body === "object" && body && "error" in body && typeof body.error === "string"
            ? body.error
            : "The message was not sent. Refresh and try again.",
        );
      setSessionMessageDraft(itemId, null);
      if (area) area.value = "";
      const waits =
        typeof body === "object" && body && "waits" in body && typeof body.waits === "string"
          ? body.waits
          : null;
      show(
        waits ?? (startFresh ? "Starting fresh" : response.status === 202 ? "Queued" : "Sent"),
        false,
      );
    } catch (error) {
      journalCaught(error, "session-message.submit.fetch", null);
      show(error instanceof Error ? error.message : "The message was not sent. Try again.", false);
    }
    for (const control of controls) control.disabled = false;
    await reload();
  })();
  return true;
}
