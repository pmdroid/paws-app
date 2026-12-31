import { visiblePage } from "./navigation";
import { routePath, type Route } from "./route";

export const PAGE_SHORTCUTS: { keys: string; label: string; route: Route }[] = [
  { keys: "g o", label: "Overview", route: { view: "overview" } },
  { keys: "g i", label: "Issues", route: { view: "issues", id: null } },
  { keys: "g a", label: "Approvals", route: { view: "approvals", id: null } },
  { keys: "g m", label: "Merge queue", route: { view: "mergeQueue" } },
  { keys: "g r", label: "Runners", route: { view: "runners", id: null } },
  { keys: "g f", label: "Findings", route: { view: "findings" } },
];

export const ISSUE_LIST_SHORTCUTS = [
  ["j k", "move"],
  ["↵", "open"],
  ["x", "select"],
  ["/", "filter"],
  ["g m", "merge queue"],
  ["?", "all shortcuts"],
] as const;

const SEQUENCE_WINDOW_MS = 1000;

export function shortcutFor(sequence: string): Route | "help" | null {
  if (sequence === "?") return "help";
  return (
    PAGE_SHORTCUTS.find(
      (shortcut) => shortcut.keys === sequence && visiblePage(shortcut.route.view),
    )?.route ?? null
  );
}

export function typing(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || typeof element.tagName !== "string") return false;
  return element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName);
}

export const OVERVIEW_ROW_SHORTCUTS = [
  ["j k", "move"],
  ["↵", "open"],
  ["a", "answer"],
] as const;

export function selectedOverviewRow(): HTMLElement | null {
  return document.querySelector('.overview-grid[data-selected="true"]');
}

function overviewShortcut(event: KeyboardEvent): boolean {
  if (event.shiftKey || !["j", "k", "Enter", "a"].includes(event.key)) return false;
  const selected = selectedOverviewRow();
  if (!selected) return false;
  if (
    (event.target as HTMLElement | null)?.closest?.(
      event.key === "Enter"
        ? "a, button, summary, [role], [tabindex]:not(#content)"
        : "a:not([data-overview-open]), button, summary, [role], [tabindex]:not(#content, [data-overview-open])",
    )
  )
    return false;
  event.preventDefault();
  if (event.key === "Enter" || event.key === "a") {
    selected
      .querySelector<HTMLElement>(
        event.key === "a" ? "[data-overview-answer]" : "[data-overview-open]",
      )
      ?.click();
    return true;
  }
  const rows = [...document.querySelectorAll<HTMLElement>(".overview-grid")];
  const next = rows[rows.indexOf(selected) + (event.key === "j" ? 1 : -1)];
  if (!next) return true;
  delete selected.dataset.selected;
  next.dataset.selected = "true";
  next.querySelector<HTMLElement>("[data-overview-open]")?.focus({ preventScroll: true });
  next.scrollIntoView({ block: "nearest" });
  return true;
}

export function focusFilterOnSlash(input: HTMLInputElement | null) {
  if (!input) return;
  const document = input.ownerDocument;
  const Element = document.defaultView?.Element;
  const keydown = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.key !== "/" ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      !Element ||
      !(event.target instanceof Element) ||
      event.target.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="dialog"]',
      ) ||
      document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]') ||
      input.disabled ||
      document.querySelector(":is(.issue-picker, .work-panel):popover-open") ||
      input.getClientRects().length === 0
    )
      return;
    event.preventDefault();
    input.focus();
  };
  document.addEventListener("keydown", keydown);
  return () => document.removeEventListener("keydown", keydown);
}

export function createShortcuts({
  navigate,
  openHelp,
  onPageKey,
}: {
  navigate(path: string): void;
  openHelp(): void;
  onPageKey?(key: string): boolean;
}): { dispose(): void } {
  let pending = 0;
  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.repeat ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey
    )
      return;
    if (typing(event.target) || document.querySelector('[role="dialog"], dialog[open]')) return;
    const waiting = pending > 0 && Date.now() - pending <= SEQUENCE_WINDOW_MS;
    pending = 0;
    const key = event.key.length === 1 ? event.key : "";
    const shortcut = shortcutFor(waiting ? `g ${key.toLowerCase()}` : key);
    if (shortcut === "help") {
      event.preventDefault();
      openHelp();
    } else if (shortcut) {
      event.preventDefault();
      navigate(routePath(shortcut));
    } else if (!waiting && key.toLowerCase() === "g" && !event.shiftKey) {
      pending = Date.now();
    } else if (!waiting && overviewShortcut(event)) {
      return;
    } else if (
      !waiting &&
      onPageKey?.(event.key.length === 1 ? event.key.toLowerCase() : event.key)
    ) {
      event.preventDefault();
    }
  };
  window.addEventListener("keydown", onKeyDown);
  return { dispose: () => window.removeEventListener("keydown", onKeyDown) };
}

export const ISSUE_SHORTCUTS: [string, string][] = [
  ["J K", "Navigate entries"],
  ["Enter", "Toggle details"],
  ["T", "Transcript"],
  ["[ ]", "Previous / next issue"],
  ["o", "Open the issue in its tracker"],
  ["p", "Open PR"],
  ["e", "Controls"],
  ["esc", "Back"],
];
