import { contextFacts, contextLink, contextSection, workspaceContext } from "./workspace-context";
import { isIssueKey } from "../../../core";
import { dashboardIssuePath } from "../../../dashboard-links";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { durationLabel, esc } from "./format";
import { issueVmPhaseLabel, issueVmProviderLabel } from "./issue-vms";
import type { ItemState } from "../contract";
import { settingsStatus } from "./settings-markup";
import { settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection, statusGlyph } from "./ui/design-markup";

async function readIssueStatus(engine: string, identifier: string): Promise<DebugResult> {
  const response = await fetch(new URL(DEBUG_PATH, engine), {
    method: "POST",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "x-paws-csrf": readCsrfToken(document),
    },
    body: JSON.stringify({ identifier }),
  });
  const data = await response.json().catch((error: unknown) => {
    journalCaught(error, "workspace-debug.request.json", null);
    return {};
  });
  if (!response.ok)
    throw new Error(
      typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
    );
  return data as DebugResult;
}

const DEBUG_PATH = "/api/settings/issue-vm/debug";

type DebugResult = {
  identifier: string;
  linearUrl: string;
  delegated: boolean;
  pawsUrl?: string | null;
  sessionStartedAt?: number | null;
  phase?: {
    phase: string;
    provider: string | null;
    providerLabel?: string;
    since: number;
    detail: string | null;
  } | null;
};

const PHASE_STATES: Readonly<Record<string, ItemState>> = {
  waiting: "queued",
  asleep: "stopped",
  failed: "needs_human",
};

function vmRow({ delegated, phase }: DebugResult): string {
  let status: string;
  let detail: string | null;
  if (phase) {
    const parts = [issueVmPhaseLabel(phase.phase)];
    if (phase.provider) parts.push(issueVmProviderLabel({ ...phase, provider: phase.provider }));
    if (Number.isFinite(phase.since))
      parts.push(durationLabel(Math.max(0, Date.now() - phase.since)));
    status = statusGlyph({
      state: PHASE_STATES[phase.phase] ?? "running",
      label: parts.join(" · "),
    });
    detail = phase.detail;
  } else if (delegated) {
    status = settingsStatus("off", "Delegated to Paws");
    detail = "No issue VM has been reported yet.";
  } else {
    status = settingsStatus("off", "Not delegated to Paws");
    detail =
      "Open the issue in Linear and choose Delegate to Paws, then refresh the status here. That uses the normal issue path and may create a billable VM.";
  }
  return settingsRow(
    { label: "Issue VM" },
    `${status}${detail ? `<small class="ds-hint">${esc(detail)}</small>` : ""}`,
  );
}

function sessionRow({ sessionStartedAt }: DebugResult): string {
  if (sessionStartedAt == null || !Number.isFinite(sessionStartedAt)) return "";
  const date = new Date(sessionStartedAt);
  if (!Number.isFinite(date.getTime())) return "";
  const shown = date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return settingsRow(
    {
      label: "Paws session",
      hint: "An existing run or heartbeat does not prove a fresh install.",
    },
    `<span>Started <time datetime="${date.toISOString()}">${esc(shown)}</time></span>`,
  );
}

function linksRow(result: DebugResult): string {
  const links: string[] = [];
  try {
    const target = new URL(result.linearUrl);
    if (target.origin === "https://linear.app" && !target.username && !target.password)
      links.push(
        `<a class="btn" href="${esc(target.href)}" target="_blank" rel="noopener noreferrer">Open in Linear</a>`,
      );
  } catch (error) {
    journalCaught(error, "workspace-debug.debug-link", null);
  }
  const issuePath = dashboardIssuePath(result.identifier);
  if (isIssueKey(result.identifier) && result.pawsUrl === issuePath)
    links.push(`<a class="btn" href="${esc(issuePath)}">Open Paws issue</a>`);
  return links.length
    ? settingsRow({ label: "Open" }, `<div class="settings-links">${links.join("")}</div>`)
    : "";
}

export function createDebugSettings() {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let availability: "loading" | "enabled" | "disabled" | "error" = "loading";
  let problem: string | null = null;
  let debugIdentifier = "";
  let debugResult: DebugResult | null = null;
  let debugBusy = false;
  let debugCheck = 0;
  let debugMount = 0;
  const admin = () => settingsAreEditable();
  const unavailable = () =>
    settingsRow(
      { label: "Issue VM diagnostics", hint: "Shows how far Paws got with a Linear test issue." },
      availability === "loading"
        ? '<p class="settings-empty" role="status">Checking whether diagnostics are available…</p>'
        : availability === "disabled"
          ? settingsStatus("off", "Not enabled for this workspace")
          : `<div role="alert">${settingsStatus("bad", "Could not check whether diagnostics are available. Reload this page to try again.")}</div>`,
    );
  const testForm = () =>
    `<form data-vm-debug>${settingsRow(
      {
        label: "Linear test issue",
        controlId: "issue-vm-test-identifier",
        hint: "Staging only. Use a new, disposable issue for each test. Checking or refreshing its status does not start a VM.",
      },
      `<input id="issue-vm-test-identifier" name="identifier" type="text" placeholder="TEST-123" autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="26" value="${esc(debugIdentifier)}" aria-describedby="issue-vm-test-identifier-hint" required><button class="btn compact" type="submit"${debugBusy ? " disabled" : ""}>${debugBusy ? "Checking…" : debugResult ? "Refresh status" : "Check test issue"}</button>${problem ? `<div role="alert">${settingsStatus("bad", problem)}</div>` : ""}`,
    )}</form>`;
  const debugSection = () => {
    const heading = settingsSection("Test an issue VM");
    if (availability !== "enabled") return `<section>${heading}${unavailable()}</section>`;
    const result = debugResult
      ? `${settingsSection(debugResult.identifier)}${vmRow(debugResult)}${sessionRow(debugResult)}${linksRow(debugResult)}`
      : "";
    return `<section id="issue-vm-debug">${heading}${testForm()}<div aria-live="polite" aria-busy="${debugBusy}">${result}</div></section>`;
  };
  const loadDebug = async () => {
    if (!engine || !admin()) return;
    const mount = debugMount;
    try {
      const response = await fetch(new URL(DEBUG_PATH, engine), {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const enabled = response.ok && (await response.json()).enabled === true;
      if (mount !== debugMount || !admin()) return;
      availability = enabled
        ? "enabled"
        : response.status === 404 || response.ok
          ? "disabled"
          : "error";
      paint();
    } catch (error) {
      journalCaught(error, "workspace-debug.debug-capability", null);
      if (mount !== debugMount || !admin()) return;
      availability = "error";
      paint();
    }
  };
  const checkDebug = async (form: HTMLFormElement) => {
    if (!engine || availability !== "enabled" || !admin() || debugBusy) return;
    const identifier = form
      .querySelector<HTMLInputElement>("[name=identifier]")!
      .value.trim()
      .toUpperCase();
    debugIdentifier = identifier;
    debugResult = null;
    problem = null;
    if (!isIssueKey(identifier) || !/\d/.test(identifier)) {
      problem = "Enter a Linear test issue identifier, for example TEST-123.";
      paint();
      return;
    }
    const check = ++debugCheck;
    debugBusy = true;
    paint();
    try {
      const result = await readIssueStatus(engine, identifier);
      if (check === debugCheck) debugResult = result;
    } catch (error) {
      if (check === debugCheck) {
        problem = error instanceof Error ? error.message : "Try again.";
      }
    } finally {
      if (check === debugCheck) {
        debugBusy = false;
        paint();
      }
    }
  };
  const editDebug = (event: Event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.id !== "issue-vm-test-identifier") return;
    debugIdentifier = input.value;
    if (debugResult || debugBusy || problem) {
      debugCheck++;
      debugResult = null;
      debugBusy = false;
      problem = null;
      paint();
    }
  };
  function paint() {
    if (!root) return;
    workspaceContext(
      root,
      contextSection(
        "Environment",
        contextFacts([
          ["Test issues", availability],
          ["Last check", debugResult?.identifier ?? "—"],
        ]) + contextLink("Issue VMs", { view: "workspace", page: "issue-vms" }),
      ),
    );
    renderMarkup(root, debugSection());
  }
  const submit = (event: Event) => {
    const form = event.target;
    if (!(form instanceof Element) || !form.matches("[data-vm-debug]")) return;
    event.preventDefault();
    void checkDebug(form as HTMLFormElement);
  };

  return {
    mount(next: HTMLElement | null, nextEngine: string) {
      if (next === root && nextEngine === engine) return;
      root?.removeEventListener("submit", submit);
      root?.removeEventListener("input", editDebug);
      root = next;
      engine = nextEngine;
      availability = "loading";
      debugIdentifier = "";
      debugResult = null;
      debugBusy = false;
      problem = null;
      debugCheck++;
      debugMount++;
      if (!root || !admin()) return;
      root.addEventListener("submit", submit);
      root.addEventListener("input", editDebug);
      paint();
      void loadDebug();
    },
  };
}
