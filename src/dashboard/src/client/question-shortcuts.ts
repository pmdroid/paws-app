/** Keys on the Questions page: j and k move, enter opens the row, a answers the shown question. */
export function questionShortcut(
  key: string,
  page: {
    /** Whether the address names a question; then j and k open the next question's address. */
    open: boolean;
    select(key: string): void;
    navigate(href: string): void;
  },
): boolean {
  const rows = [...document.querySelectorAll<HTMLElement>("[data-question-row]")];
  const selected = rows.find((row) => row.dataset.selected === "true");
  const link = (row: HTMLElement | undefined) =>
    row?.querySelector<HTMLAnchorElement>("[data-question-open]");
  if (key === "j" || key === "k") {
    if (!rows.length) return false;
    const reach = page.open ? rows.filter((row) => row.dataset.questionId !== undefined) : rows;
    const next = reach[(selected ? reach.indexOf(selected) : -1) + (key === "j" ? 1 : -1)];
    const href = link(next)?.getAttribute("href");
    if (!next || !href) return true;
    if (page.open) page.navigate(href);
    else {
      page.select(next.dataset.questionRow!);
      const shown = document.querySelector<HTMLElement>(
        '[data-question-row][data-selected="true"]',
      );
      link(shown ?? undefined)?.focus({ preventScroll: true });
      shown?.scrollIntoView({ block: "nearest" });
    }
    return true;
  }
  if (key === "Enter") {
    if (!selected || document.activeElement?.closest("a, button, summary")) return false;
    link(selected)?.click();
    return true;
  }
  if (key !== "a") return false;
  const primary = document.querySelector<HTMLElement>("[data-question-primary]");
  const field = document.querySelector<HTMLElement>('.questions-rail textarea[name="answer"]');
  if (primary) primary.click();
  else if (field?.getClientRects().length) field.focus();
  else if (field) link(selected)?.click();
  else return false;
  return true;
}
