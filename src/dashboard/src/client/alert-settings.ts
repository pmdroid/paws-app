import {
  contextFacts,
  contextLink,
  contextSection,
  contextTotal,
  workspaceContext,
} from "./workspace-context";
import { readHealthAlerts, renderHealthAlerts, type HealthAlert } from "./health-alerts";
import { paintSettingsActions, settingsStatus } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsSection } from "./ui/design-markup";

export function createAlertSettings() {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  let active: HealthAlert[] | null | undefined;

  const list = () => {
    if (active === undefined)
      return '<p class="settings-empty" role="status">Loading active alerts…</p>';
    if (active === null)
      return `<div class="col items-start"><div role="alert">${settingsStatus("bad", "Alerts couldn't be loaded.")}</div><button class="btn compact" type="button" data-alerts="reload">Try again</button></div>`;
    return (
      renderHealthAlerts(active, new Date().toISOString()) ||
      '<p class="settings-empty">No active alerts.</p>'
    );
  };
  const paint = () => {
    if (!root) return;
    if (root.isConnected && root.closest(".ws-layout")) {
      paintSettingsActions(
        `<button class="btn" type="button" data-health-refresh${!engine || active === undefined ? " disabled" : ""}>Refresh</button>`,
      );
      document.querySelector("[data-health-refresh]")?.addEventListener("click", () => {
        active = undefined;
        void load();
      });
      const summary = active
        ? contextTotal(active.length, "active") +
          contextFacts([
            ["Critical", active.filter((alert) => alert.severity === "critical").length],
            ["Warnings", active.filter((alert) => alert.severity === "warning").length],
            ["Info", active.filter((alert) => alert.severity === "info").length],
          ])
        : "";
      workspaceContext(
        root,
        contextSection(
          "Health checks",
          summary + contextLink("Health", { view: "workspace", page: "health" }),
        ),
      );
    }
    const status = active
      ? `data-workspace-status="${active.length === 0 ? "No active alerts" : active.length + (active.length === 1 ? " active alert" : " active alerts")}" data-workspace-tone="${active.length ? "warn" : "ok"}"`
      : "";
    renderMarkup(
      root,
      engine
        ? `<div ${status}>${settingsSection("Active")}${list()}</div>`
        : `<div role="alert">${settingsStatus("bad", "Connect to your Paws dashboard to see alerts.")}</div>`,
    );
  };

  const load = async () => {
    const started = ++generation;
    paint();
    const alerts = await readHealthAlerts();
    if (started !== generation) return;
    active = alerts;
    paint();
  };

  const click = (event: Event) => {
    if (!(event.target as Element).closest('[data-alerts="reload"]')) return;
    active = undefined;
    void load();
  };

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", click);
      root = next;
      root.addEventListener("click", click);
      engine = nextEngine;
      active = undefined;
      if (engine) void load();
      else {
        generation += 1;
        paint();
      }
    },
  };
}
