export const AGENT_ACCOUNT_SHORTCUTS = [
  ["j k", "move"],
  ["↵", "manage"],
  ["n", "sign in"],
] as const;

function focusAccount(element: HTMLElement | null | undefined) {
  let fold = element?.closest("details");
  while (fold) {
    fold.open = true;
    fold = fold.parentElement?.closest("details");
  }
  element?.focus();
}

export function agentAccountShortcut(key: string): boolean {
  const root = document.querySelector("#agent-account-settings");
  if (!root || root.closest("[hidden]") || document.querySelector("dialog[open]")) return false;
  const active = document.activeElement;
  if (key === "n") {
    const option = root.querySelector<HTMLElement>(
      "[data-sign-in-option] input, [data-sign-in-option] button:not(.ds-help-trigger)",
    );
    focusAccount(option);
    return option !== null;
  } else if (key === "j" || key === "k") {
    const rows = [...root.querySelectorAll<HTMLElement>(".acct-row")];
    const current = rows.findIndex((row) => row.closest("[data-account-id]")?.contains(active));
    const next =
      current === -1 ? (key === "j" ? 0 : rows.length - 1) : current + (key === "j" ? 1 : -1);
    if (!rows.length) return false;
    focusAccount(rows[Math.max(0, Math.min(next, rows.length - 1))]);
    return true;
  } else if (key === "Enter" && active?.matches(".acct-row") && root.contains(active)) {
    const manage = active.querySelector<HTMLButtonElement>("[data-account-manage]");
    if (!manage) return false;
    manage.click();
    return true;
  }
  return false;
}
