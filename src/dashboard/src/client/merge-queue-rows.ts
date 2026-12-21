export const mergeRows: { selected: string | null; opened: Map<string, boolean> } = {
  selected: null,
  opened: new Map(),
};

export function toggleMergeRow(button: Element): void {
  const id = button.closest<HTMLElement>("[data-merge-row]")?.dataset.mergeRow;
  if (id === undefined) return;
  mergeRows.selected = id;
  mergeRows.opened.set(id, button.getAttribute("aria-expanded") !== "true");
}

/** The keys of the Merge queue page. `false` leaves the key to the browser. */
export function mergeQueueShortcut(key: string, paint: () => void, refresh: () => void): boolean {
  const rows = [...document.querySelectorAll<HTMLElement>("[data-merge-row]")];
  const selected = rows.find((row) => row.dataset.selected === "true");
  if (key === "r" && document.querySelector(".merge-queue")) {
    refresh();
    return true;
  }
  if (!selected) return false;
  if (key === "j" || key === "k") {
    const next = rows[rows.indexOf(selected) + (key === "j" ? 1 : -1)];
    if (!next) return true;
    mergeRows.selected = next.dataset.mergeRow!;
    paint();
    const row = document.querySelector<HTMLElement>('[data-merge-row][data-selected="true"]');
    opener(row)?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
    return true;
  }
  if (key === "Enter") {
    if (document.activeElement?.closest("a, button, summary")) return false;
    opener(selected)?.click();
    return true;
  }
  if (key === "o") {
    selected.querySelector<HTMLElement>("a[data-merge-pull]")?.click();
    return true;
  }
  return false;
}

/** What Enter presses: a waiting row opens in place, a finished one opens its issue. */
function opener(row: HTMLElement | null): HTMLElement | null | undefined {
  return (
    row?.querySelector<HTMLElement>('[data-action="merge-expand"]') ??
    row?.querySelector<HTMLElement>("a[data-merge-open]")
  );
}
