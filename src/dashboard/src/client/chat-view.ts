import { toggleTranscriptFilter, transcriptFilters } from "./transcript-filter";

function showFilters(open: boolean) {
  const options = document.getElementById("transcript-options");
  if (!options) return;
  options.hidden = !open;
  document.getElementById("transcript-filter")?.setAttribute("aria-expanded", String(open));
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
  if (!feed) return null;
  return {
    run: feed.dataset.chat,
    scrollTop: feed.scrollTop,
    atBottom: feed.scrollHeight - feed.clientHeight - feed.scrollTop < 36,
    open: root.querySelector("#transcript-options")?.hasAttribute("hidden") === false,
  };
}

export function restoreChat(root: Element, previous: ReturnType<typeof captureChat>) {
  const feed = root.querySelector<HTMLElement>(".issue-chat");
  if (!feed) return;
  const same = previous?.run === feed.dataset.chat;
  if (same && previous?.open) showFilters(true);
  const questions = feed.querySelector<HTMLElement>("#issue-questions");
  if (same && previous && !previous.atBottom) feed.scrollTop = previous.scrollTop;
  else if (questions && questions.offsetHeight > feed.clientHeight)
    feed.scrollTop = questions.offsetTop;
  else feed.scrollTop = feed.scrollHeight;
}
