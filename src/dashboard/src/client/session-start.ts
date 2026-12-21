import { journalCaught } from "../journal";
import { renderMarkup } from "./theme";
import { LINEAR_SESSION_API_PATH } from "../session-start";
import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import { settingsRow } from "./ui/design-markup";
import { renderWorkPanel, SESSION_START_PANEL } from "./work-panel";
import { focusOnOpen, offerWorkPanel, showPanelError } from "./work-panel-control";

export function createSessionStart(reload: () => Promise<void>) {
  let root: HTMLElement | null = null;
  let checked = false;
  let available = false;
  let local = false;
  let visible = true;
  return {
    mount(element: HTMLElement, engineUrl: string | null, source: string | undefined, show = true) {
      root = element;
      visible = show;
      local =
        engineUrl !== null && new URL(engineUrl).origin === location.origin && source === "live";
      element.hidden = !local || !available || !visible;
      offerWorkPanel(SESSION_START_PANEL, !element.hidden);
      if (!local || checked) return;
      checked = true;
      void fetch(LINEAR_SESSION_API_PATH, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      })
        .then(async (response) => (response.ok ? (response.json() as Promise<unknown>) : null))
        .then((body) => {
          available =
            typeof body === "object" &&
            body !== null &&
            "available" in body &&
            body.available === true;
          if (!root || !available) return;
          renderMarkup(root, renderSessionStart());
          focusOnOpen(root);
          root.querySelector("form")?.addEventListener("submit", (event) => {
            event.preventDefault();
            void submit();
          });
          root.hidden = !local || !visible;
          offerWorkPanel(SESSION_START_PANEL, !root.hidden);
        })
        .catch((caughtError1) => {
          journalCaught(caughtError1, "session-start.mount.then", null);
          return undefined;
        });
    },
  };

  async function submit(): Promise<void> {
    const form = root?.querySelector<HTMLFormElement>("form");
    const button = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    const status = root?.querySelector<HTMLElement>("[data-panel-status]");
    if (!root || !form || !button || !status || button.disabled) return;
    const panel = root;
    const target = new FormData(form).get("target");
    if (typeof target !== "string") return;
    button.disabled = true;
    button.textContent = "Starting…";
    status.textContent = "";
    showPanelError(panel, null);
    try {
      const response = await fetch(LINEAR_SESSION_API_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
        body: JSON.stringify({ target }),
      });
      const body: unknown = await response.json();
      if (!response.ok)
        throw new Error(
          typeof body === "object" &&
            body !== null &&
            "error" in body &&
            typeof body.error === "string"
            ? body.error
            : "The session could not be started.",
        );
      if (
        typeof body !== "object" ||
        body === null ||
        !("id" in body) ||
        typeof body.id !== "string"
      )
        throw new Error("Linear returned no session.");
      const url = "url" in body && typeof body.url === "string" ? safeLinearUrl(body.url) : null;
      renderMarkup(
        status,
        `Session started.${url ? ` <a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open in Linear</a>` : ""}`,
      );
      form.reset();
      await reload();
    } catch (error) {
      journalCaught(error, "session-start.submit.fetch", null);
      showPanelError(
        panel,
        error instanceof Error ? error.message : "The session could not be started.",
      );
    } finally {
      button.disabled = false;
      button.textContent = "Start session";
    }
  }
}

export function renderSessionStart(): string {
  return renderWorkPanel({
    id: SESSION_START_PANEL,
    title: "Start Linear session",
    submit: "Start session",
    rows: settingsRow(
      {
        label: "Issue or comment thread",
        controlId: "linear-session-target",
        hint: "An issue identifier, or the link to a root comment thread.",
      },
      '<input id="linear-session-target" name="target" required maxlength="2048" autocomplete="off" spellcheck="false" placeholder="ENG-123 or a Linear comment link" aria-describedby="linear-session-target-hint" />',
    ),
  });
}

function safeLinearUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.origin === "https://linear.app" ? url.href : null;
  } catch (caughtError2) {
    journalCaught(caughtError2, "session-start.safeLinearUrl", null);
    return null;
  }
}
