import { toggleTranscriptFilter, transcriptFilters } from "./transcript-filter";

function showFilters(open: boolean) {
  const options = document.getElementById("transcript-options");
  if (!options) return;
  options.hidden = !open;
  document.getElementById("transcript-filter")?.setAttribute("aria-expanded", String(open));
}

function openIssueDialog(dialog: HTMLDialogElement) {
  const trigger = document.querySelector<HTMLButtonElement>(`[data-issue-dialog="${dialog.id}"]`);
  const menu = trigger?.closest("details");
  if (menu) menu.open = false;
  dialog.showModal();
  trigger?.setAttribute("aria-expanded", "true");
  dialog.onclose = () => {
    trigger?.setAttribute("aria-expanded", "false");
    (menu?.querySelector("summary") ?? trigger)?.focus({ preventScroll: true });
  };
}

export function registerChatFilters(paint: () => void) {
  document.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.dataset.transcriptGroup) return;
    toggleTranscriptFilter(input.dataset.transcriptGroup);
    // Why: Unchecking the last category resets to Messages and may leave the markup unchanged.
    input.checked = transcriptFilters().some((group) => group === input.dataset.transcriptGroup);
    paint();
  });
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const open = target.closest<HTMLElement>("[data-issue-dialog]")?.dataset.issueDialog;
    const dialog = open ? document.getElementById(open) : null;
    if (dialog instanceof HTMLDialogElement) openIssueDialog(dialog);
    if (target.closest("[data-close-issue-dialog]")) target.closest("dialog")?.close();
    if (target instanceof HTMLDialogElement && target.matches(".issue-dialog")) {
      const bounds = target.getBoundingClientRect();
      if (
        event.clientX < bounds.left ||
        event.clientX > bounds.right ||
        event.clientY < bounds.top ||
        event.clientY > bounds.bottom
      )
        target.close();
    }
    if (target.closest("#transcript-filter")) {
      showFilters(document.getElementById("transcript-options")?.hidden === true);
    } else if (!target.closest(".issue-feed-filter")) showFilters(false);
  });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !document.querySelector("#transcript-options:not([hidden])"))
        return;
      event.preventDefault();
      event.stopPropagation();
      showFilters(false);
      document.getElementById("transcript-filter")?.focus();
    },
    true,
  );
}

export function captureChat(root: Element) {
  const feed = root.querySelector<HTMLElement>(".issue-chat");
  const dialog = root.querySelector<HTMLDialogElement>(".issue-dialog[open]");
  const rail = root.querySelector<HTMLElement>("#issue-details");
  return {
    issue: root.querySelector(".issue-code")?.textContent,
    dialog: dialog?.id,
    dialogScroll: dialog?.scrollTop ?? 0,
    railScroll: rail?.scrollTop ?? 0,
    run: feed?.dataset.chat,
    scrollTop: feed?.scrollTop ?? 0,
    atBottom: !feed || feed.scrollHeight - feed.clientHeight - feed.scrollTop < 36,
    open: root.querySelector("#transcript-options")?.hasAttribute("hidden") === false,
  };
}

export function restoreChat(root: Element, previous: ReturnType<typeof captureChat> | null) {
  if (!previous) return;
  const feed = root.querySelector<HTMLElement>(".issue-chat");
  const sameIssue =
    previous.issue && previous.issue === root.querySelector(".issue-code")?.textContent;
  if (sameIssue) {
    const rail = root.querySelector<HTMLElement>("#issue-details");
    if (rail) rail.scrollTop = previous.railScroll;
    const dialog = previous.dialog ? root.querySelector(`dialog#${previous.dialog}`) : null;
    if (dialog instanceof HTMLDialogElement && !dialog.open) {
      openIssueDialog(dialog);
      dialog.scrollTop = previous.dialogScroll;
    }
  }
  if (!feed) return;
  const same = sameIssue && previous.run === feed.dataset.chat;
  if (same && previous?.open) showFilters(true);
  const questions = feed.querySelector<HTMLElement>("#issue-questions");
  if (same && previous && !previous.atBottom) feed.scrollTop = previous.scrollTop;
  else if (questions && questions.offsetHeight > feed.clientHeight)
    feed.scrollTop = questions.offsetTop;
  else feed.scrollTop = feed.scrollHeight;
}
