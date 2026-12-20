import { esc } from "./format";
import { readHealthAlerts, renderHealthAlerts, type HealthAlert } from "./health-alerts";
import { renderMarkup } from "./theme";

type Message = { text: string; failed: boolean };

export function createAlertSettings() {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  let active: HealthAlert[] | null | undefined;
  const note = (status: Message) =>
    `<p class="settings-message${status.failed ? " err" : ""}" role="${status.failed ? "alert" : "status"}">${esc(status.text)}</p>`;

  const paint = () => {
    if (!root) return;
    if (!engine) {
      renderMarkup(
        root,
        `<section class="settings-section"><div class="col">${note({ text: "Connect to your Paws dashboard to see alerts.", failed: true })}</div></section>`,
      );
      return;
    }
    const activeList =
      active === undefined
        ? note({ text: "Loading active alerts…", failed: false })
        : active === null
          ? note({ text: "Alerts couldn't be loaded.", failed: true })
          : renderHealthAlerts(active, new Date().toISOString()) ||
            '<p class="sub">No active alerts.</p>';
    renderMarkup(
      root,
      `<section class="settings-section"><div class="settings-label"><h2>Active</h2></div><div class="col">${activeList}</div></section>`,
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

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root = next;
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
