export const AGENT_ACCOUNT_SHORTCUTS = [
  ["j k", "move"],
  ["Enter", "manage"],
  ["n", "add account"],
] as const;

export function agentAccountShortcut(key: string): boolean {
  const root = document.querySelector("#agent-account-settings");
  if (!root || root.closest("[hidden]") || document.querySelector("dialog[open]")) return false;
  const active = document.activeElement;
  if (key === "n") {
    const add = root.querySelector<HTMLDetailsElement>("#agent-account-add");
    if (!add) return false;
    add.open = true;
    add.querySelector("select")?.focus();
    return true;
  } else if (key === "j" || key === "k") {
    const rows = [...root.querySelectorAll<HTMLElement>(".acct-row")];
    const current = rows.findIndex((row) => row.closest("[data-account-id]")?.contains(active));
    const next =
      current === -1 ? (key === "j" ? 0 : rows.length - 1) : current + (key === "j" ? 1 : -1);
    if (!rows.length) return false;
    rows[Math.max(0, Math.min(next, rows.length - 1))]?.focus();
    return true;
  } else if (key === "Enter" && active?.matches(".acct-row") && root.contains(active)) {
    const manage = active.querySelector<HTMLButtonElement>("[data-account-manage]");
    if (!manage) return false;
    manage.click();
    return true;
  }
  return false;
}
