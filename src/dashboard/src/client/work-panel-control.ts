export function offerWorkPanel(id: string, offered: boolean): void {
  for (const button of document.querySelectorAll<HTMLElement>(`[data-panel-open="${id}"]`))
    button.hidden = !offered;
  if (!offered) closeWorkPanel(id);
  else if (location.hash === "#" + id) {
    const panel = document.getElementById(id);
    if (!panel?.showPopover || !panel.isConnected) return;
    history.replaceState(history.state, "", location.pathname + location.search);
    panel.showPopover();
  }
}

export function closeWorkPanel(id: string): void {
  const panel = document.getElementById(id);
  if (panel?.matches(":popover-open")) panel.hidePopover();
}

export function focusOnOpen(root: HTMLElement): void {
  const panel = root.querySelector<HTMLElement>(".work-panel");
  panel?.addEventListener("toggle", (event) => {
    if (event.newState === "open") panel.querySelector<HTMLElement>("[name]")?.focus();
  });
}

export function showPanelError(root: HTMLElement, message: string | null): void {
  const line = root.querySelector<HTMLElement>("[data-panel-error]");
  if (!line) return;
  line.hidden = message === null;
  line.querySelector("p")!.textContent = message ?? "";
}
