import { showEarlierUpdates, toggleTranscriptFilter, transcriptFilters } from "./transcript-filter";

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

export function scrollToIssueSection(section: HTMLElement) {
  if (section.id === "issue-questions" && section.closest(".issue-pending")) {
    section.scrollIntoView({ block: "nearest" });
    return;
  }
  const feed = section.closest<HTMLElement>(".issue-chat");
  if (!feed || getComputedStyle(feed).overflowY !== "auto") {
    section.scrollIntoView({ block: "start" });
    return;
  }
  // Why: Aligning the whole page to a question can tuck the issue title under the sticky toolbar.
  feed.scrollTop += section.getBoundingClientRect().top - feed.getBoundingClientRect().top;
  feed.scrollIntoView({ block: "nearest" });
}

export function registerChatFilters(paint: () => void) {
  document.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.dataset.transcriptGroup) return;
    toggleTranscriptFilter(input.dataset.transcriptGroup);
    // Why: Unchecking the last category resets to Agent only and may leave the markup unchanged.
    input.checked = transcriptFilters().some((group) => group === input.dataset.transcriptGroup);
    paint();
  });
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("[data-earlier-updates]")) {
      const feed = target.closest<HTMLElement>(".issue-chat");
      const run = feed?.dataset.chat || document.querySelector(".issue-code")?.textContent;
      if (!feed || !run) return;
      const shown = feed.querySelectorAll(".issue-feed-entry").length;
      showEarlierUpdates(run);
      paint();
      // Why: Keep the previous first entry in view, with the earlier messages just above it.
      const rows = document.querySelectorAll<HTMLElement>(".issue-chat .issue-feed-entry");
      const previous = rows[rows.length - shown];
      previous?.focus({ preventScroll: true });
      previous?.scrollIntoView({ block: "end" });
      return;
    }
    const notes = target.closest<HTMLDetailsElement>("[data-question-context]");
    if (notes && !notes.open && target.closest("summary")) {
      // Why: On short screens the notes can open entirely below the visible transcript.
      requestAnimationFrame(() => {
        if (notes.open && notes.isConnected) scrollToIssueSection(notes);
      });
    }
    const jump = target.closest<HTMLElement>("[data-issue-jump]")?.dataset.issueJump;
    if (jump) {
      const section = document.getElementById(jump);
      if (!section) return;
      section.tabIndex = -1;
      section.focus({ preventScroll: true });
      scrollToIssueSection(section);
      return;
    }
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

// Why: Controls can shrink the transcript just before a repaint, before ResizeObserver runs.
const heights = new WeakMap<HTMLElement, number>();

function nearBottom(feed: HTMLElement) {
  const height = heights.get(feed) ?? feed.clientHeight;
  return feed.scrollHeight - Math.max(height, feed.clientHeight) - feed.scrollTop < 36;
}

// Why: Only the selected tab is mounted. Keep the latest reading position for this issue.
let reading:
  | {
      issue: string | null | undefined;
      contexts: Set<string | undefined>;
      run?: string | undefined;
      scrollTop?: number;
      atBottom?: boolean;
    }
  | undefined;

export function captureChat(root: Element) {
  const feed = root.querySelector<HTMLElement>(".issue-chat");
  const dialog = root.querySelector<HTMLDialogElement>(".issue-dialog[open]");
  const rail = root.querySelector<HTMLElement>("#issue-details");
  const issue = root.querySelector(".issue-code")?.textContent;
  if (!reading || !issue || reading.issue !== issue) reading = { issue, contexts: new Set() };
  if (root.querySelector("[data-question-context]")) {
    reading.contexts = new Set(
      [...root.querySelectorAll<HTMLElement>("[data-question-context][open]")].map(
        (el) => el.dataset.questionContext,
      ),
    );
  }
  if (feed) {
    reading.run = feed.dataset.chat;
    reading.scrollTop = feed.scrollTop;
    reading.atBottom = nearBottom(feed);
  }
  return {
    ...reading,
    dialog: dialog?.id,
    dialogScroll: dialog?.scrollTop ?? 0,
    railScroll: rail?.scrollTop ?? 0,
    scrollTop: reading.scrollTop ?? 0,
    atBottom: reading.atBottom ?? true,
    open: root.querySelector("#transcript-options")?.hasAttribute("hidden") === false,
  };
}

let chatSize: ResizeObserver | undefined;

function showLatest(feed: HTMLElement) {
  const questions = feed.querySelector<HTMLElement>("#issue-questions");
  feed.scrollTop =
    questions && questions.offsetHeight > feed.clientHeight
      ? questions.offsetTop
      : feed.scrollHeight;
}

export function restoreChat(root: Element, previous: ReturnType<typeof captureChat> | null) {
  if (!previous) return;
  const feed = root.querySelector<HTMLElement>(".issue-chat");
  const sameIssue =
    previous.issue && previous.issue === root.querySelector(".issue-code")?.textContent;
  if (sameIssue) {
    for (const details of root.querySelectorAll<HTMLDetailsElement>("[data-question-context]")) {
      if (previous.contexts.has(details.dataset.questionContext)) details.open = true;
    }
    const rail = root.querySelector<HTMLElement>("#issue-details");
    if (rail) rail.scrollTop = previous.railScroll;
    const dialog = previous.dialog ? root.querySelector(`dialog#${previous.dialog}`) : null;
    if (dialog instanceof HTMLDialogElement && !dialog.open) {
      openIssueDialog(dialog);
      dialog.scrollTop = previous.dialogScroll;
    }
  }
  chatSize?.disconnect();
  if (!feed) return;
  const same = sameIssue && previous.run === feed.dataset.chat;
  if (same && previous?.open) showFilters(true);
  if (same && !previous.atBottom) feed.scrollTop = previous.scrollTop;
  else showLatest(feed);

  // Why: Late execution controls can shrink the feed after it scrolled to the latest message.
  heights.set(feed, feed.clientHeight);
  chatSize = new ResizeObserver(() => {
    if (feed.clientHeight === heights.get(feed)) return;
    if (nearBottom(feed)) showLatest(feed);
    heights.set(feed, feed.clientHeight);
  });
  chatSize.observe(feed);
}
