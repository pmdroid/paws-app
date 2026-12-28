import { journalCaught } from "../journal";
import { renderMarkup } from "./theme";
import { ISSUE_STARTS_API_PATH, type IssueStartTracker } from "../issue-starts";
import { esc, httpsHref } from "./format";
import { readCsrfToken } from "./csrf";
import { settingsRow } from "./ui/design-markup";
import { ISSUE_START_PANEL, renderWorkPanel } from "./work-panel";
import { focusOnOpen, offerWorkPanel, showPanelError } from "./work-panel-control";

type Started = { id?: string; url?: string | null; label?: string; existing?: string };

const FAILED = "The work could not be started.";

export function createIssueStart(reload: () => Promise<void>) {
  let root: HTMLElement | null = null;
  let checked = false;
  let trackers: IssueStartTracker[] = [];
  let local = false;
  let visible = true;
  return {
    mount(element: HTMLElement, engineUrl: string | null, source: string | undefined, show = true) {
      root = element;
      visible = show;
      local =
        engineUrl !== null && new URL(engineUrl).origin === location.origin && source === "live";
      element.hidden = !local || !trackers.length || !visible;
      offerWorkPanel(ISSUE_START_PANEL, !element.hidden);
      if (!local || checked) return;
      checked = true;
      void load();
    },
  };

  async function load(): Promise<void> {
    try {
      const response = await fetch(ISSUE_STARTS_API_PATH, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return;
      trackers = ((await response.json()) as { trackers?: IssueStartTracker[] }).trackers ?? [];
      if (!root || !trackers.length) return;
      renderMarkup(root, renderIssueStart(trackers));
      focusOnOpen(root);
      const form = root.querySelector("form");
      form?.addEventListener("submit", (event) => {
        event.preventDefault();
        void submit();
      });
      form?.addEventListener("change", (event) => {
        if (event.target instanceof HTMLSelectElement) showTracker(event.target.value);
      });
      root.hidden = !local || !visible;
      offerWorkPanel(ISSUE_START_PANEL, !root.hidden);
    } catch (error) {
      journalCaught(error, "issue-start.load", null);
    }
  }

  function showTracker(source: string): void {
    const tracker = trackers.find((each) => each.source === source);
    const input = root?.querySelector<HTMLInputElement>("#issue-start-target");
    const hint = root?.querySelector<HTMLElement>("#issue-start-target-hint");
    if (!tracker || !input || !hint) return;
    input.placeholder = tracker.example;
    hint.textContent = tracker.hint;
  }

  async function submit(): Promise<void> {
    const form = root?.querySelector<HTMLFormElement>("form");
    const button = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    const status = root?.querySelector<HTMLElement>("[data-panel-status]");
    if (!root || !form || !button || !status || button.disabled) return;
    const panel = root;
    const fields = new FormData(form);
    const source = fields.get("source") ?? trackers[0]?.source;
    button.disabled = true;
    button.textContent = "Starting…";
    status.textContent = "";
    showPanelError(panel, null);
    try {
      const response = await fetch(ISSUE_STARTS_API_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
        body: JSON.stringify({ source, target: fields.get("target") }),
      });
      const body = (await response.json()) as Started & { error?: string };
      if (!response.ok) throw new Error(body.error ?? FAILED);
      renderMarkup(status, renderStarted(body));
      const input = form.querySelector<HTMLInputElement>("[name=target]");
      if (input) input.value = "";
      await reload();
    } catch (error) {
      journalCaught(error, "issue-start.submit.fetch", null);
      showPanelError(panel, error instanceof Error ? error.message : FAILED);
    } finally {
      button.disabled = false;
      button.textContent = "Start work";
    }
  }
}

export function renderStarted({ url, label, existing }: Started): string {
  if (existing?.startsWith("/dashboard/"))
    return `Paws already works on this issue. <a href="${esc(existing)}">Open the work</a>`;
  const link = url ? httpsHref(url) : null;
  return link && label
    ? `Work started. <a href="${esc(link)}" target="_blank" rel="noopener noreferrer">Open in ${esc(label)}</a>`
    : "Work started.";
}

export function renderIssueStart(trackers: readonly IssueStartTracker[]): string {
  const [first] = trackers;
  if (first === undefined) return "";
  const choice =
    trackers.length === 1
      ? ""
      : settingsRow(
          { label: "Tracker", controlId: "issue-start-source" },
          `<select id="issue-start-source" name="source">${trackers
            .map(({ source, label }) => `<option value="${esc(source)}">${esc(label)}</option>`)
            .join("")}</select>`,
        );
  return renderWorkPanel({
    id: ISSUE_START_PANEL,
    title: "Start from an issue",
    submit: "Start work",
    rows: `${choice}${settingsRow(
      {
        label: trackers.length === 1 ? `${first.label} issue` : "Issue",
        controlId: "issue-start-target",
        hint: first.hint,
      },
      `<input id="issue-start-target" name="target" required maxlength="2048" autocomplete="off" spellcheck="false" placeholder="${esc(first.example)}" aria-describedby="issue-start-target-hint" />`,
    )}`,
  });
}
