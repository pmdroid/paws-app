import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import {
  sessionMessageSending,
  setSessionMessageDraft,
  setSessionMessageStatus,
} from "./session-message";

export function rememberSessionMessageDraft(target: EventTarget | null): void {
  if (!(target instanceof HTMLTextAreaElement)) return;
  const id = target.closest<HTMLFormElement>("[data-session-message]")?.dataset["sessionMessage"];
  if (id) setSessionMessageDraft(id, target.value);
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
  const message =
    form.querySelector<HTMLTextAreaElement>('textarea[name="message"]')?.value.trim() ?? "";
  if (message === "") {
    show("Write a message.", false);
    return true;
  }
  const startFresh =
    event.submitter instanceof HTMLButtonElement && event.submitter.value === "fresh";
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
      if (!response.ok)
        throw new Error(
          typeof body === "object" && body && "error" in body && typeof body.error === "string"
            ? body.error
            : "The message was not sent. Refresh and try again.",
        );
      setSessionMessageDraft(itemId, null);
      show(startFresh ? "Starting fresh" : "Sent", false);
    } catch (error) {
      journalCaught(error, "session-message.submit.fetch", null);
      show(error instanceof Error ? error.message : "The message was not sent. Try again.", false);
    }
    for (const control of controls) control.disabled = false;
    await reload();
  })();
  return true;
}
