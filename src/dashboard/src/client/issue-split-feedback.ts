/** Browser-only behaviour of the split card's feedback panel. */
import { questionAnswerLocked } from "./question-answer";

/**
 * Keeps Send feedback disabled while the feedback field is empty, as the person types. Called for
 * every input event; ignores anything but a split feedback field.
 */
export function syncSplitFeedback(target: EventTarget | null): void {
  if (!(target instanceof HTMLTextAreaElement)) return;
  const form = target.closest<HTMLFormElement>("[data-split-feedback]");
  const send = form?.querySelector<HTMLButtonElement>("[data-split-send]");
  const id = form?.dataset["questionAnswer"];
  if (!send || id === undefined) return;
  send.disabled = questionAnswerLocked(id) || target.value.trim() === "";
}
