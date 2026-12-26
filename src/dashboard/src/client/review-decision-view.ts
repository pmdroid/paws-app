import { setLinkAskDraft } from "./link-ask";

function filter(dialog: HTMLDialogElement, priority: string) {
  for (const button of dialog.querySelectorAll<HTMLElement>("[data-priority]"))
    button.setAttribute("aria-pressed", String(button.dataset.priority === priority));
  for (const entry of dialog.querySelectorAll<HTMLElement>("[data-finding]"))
    entry.hidden = !!priority && entry.dataset.finding !== priority;
}

function select(card: Element, choice: string) {
  const panels = card.querySelectorAll<HTMLElement>("[data-review-panel]");
  if (![...panels].some((panel) => panel.dataset.reviewPanel === choice)) return;
  for (const panel of panels) panel.hidden = panel.dataset.reviewPanel !== choice;
}

export function reviewDecisionClick(event: MouseEvent): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const card = target.closest(".issue-review");
  if (!card) return false;
  const button = target.closest("button");
  const dialog = target.closest("dialog");
  if (dialog && (target === dialog || button?.hasAttribute("data-review-close"))) {
    dialog.close();
    return true;
  }
  if (!button) return false;
  const { reviewOpen, priority, reviewChoose } = button.dataset;
  if (reviewOpen) {
    dialog?.close();
    const modal = [...card.querySelectorAll<HTMLDialogElement>("dialog")].find(
      (d) => d.dataset.reviewDialog === reviewOpen,
    );
    if (modal) {
      filter(modal, "");
      modal.showModal();
      modal.scrollTop = 0;
    }
    return true;
  }
  if (dialog && priority !== undefined) {
    filter(dialog, priority);
    return true;
  }
  if (reviewChoose !== undefined) {
    const previous = button.closest<HTMLElement>("[data-review-panel]")?.dataset.reviewPanel;
    if (!reviewChoose && previous === "rethink") {
      const note = card.querySelector("textarea");
      if (note) note.value = "";
      setLinkAskDraft(button.form!.dataset.linkAsk!, null);
    }
    select(card, reviewChoose);
    const focus = reviewChoose
      ? card.querySelector<HTMLElement>("[data-review-panel]:not([hidden]) :is(textarea,button)")
      : card.querySelector<HTMLElement>(`[data-review-choose="${previous}"]`);
    focus?.focus({ preventScroll: true });
    card.scrollIntoView({ block: "nearest" });
    return true;
  }
  return false;
}

// Why: Polling replaces the transcript, including native dialogs and the selected confirmation.
export function holdReviewDecision(root: Element) {
  const forms = [...root.querySelectorAll<HTMLFormElement>("form[data-review-head]")];
  if (!forms.length) return null;
  const states = forms.map((form) => {
    const modal = form.closest(".issue-review")?.querySelector<HTMLDialogElement>("dialog[open]");
    return {
      id: form.dataset.linkAsk,
      head: form.dataset.reviewHead,
      choice: form.querySelector<HTMLElement>("[data-review-panel]:not([hidden])")?.dataset
        .reviewPanel,
      dialog: modal?.dataset.reviewDialog,
      priority: modal?.querySelector<HTMLElement>('[aria-pressed="true"]')?.dataset.priority,
      scroll: modal?.scrollTop,
    };
  });
  return () => {
    for (const form of root.querySelectorAll<HTMLFormElement>("form[data-review-head]")) {
      const state = states.find(
        (s) => s.id === form.dataset.linkAsk && s.head === form.dataset.reviewHead,
      );
      if (!state) continue;
      if (state.choice !== undefined) select(form, state.choice);
      if (!state.dialog) continue;
      const modal = form
        .closest(".issue-review")
        ?.querySelector<HTMLDialogElement>(`dialog[data-review-dialog="${state.dialog}"]`);
      if (modal && !modal.open) {
        filter(modal, state.priority ?? "");
        modal.showModal();
        modal.scrollTop = state.scroll ?? 0;
      }
    }
  };
}
