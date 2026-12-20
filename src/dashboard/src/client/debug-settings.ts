import { dashboardIssuePath } from "../../../dashboard-links";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { durationLabel, esc } from "./format";
import { issueVmPhaseLabel, issueVmProviderLabel } from "./issue-vms";
import { settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";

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
const TEST_IDENTIFIER = /^[A-Z][A-Z0-9]{0,15}-[1-9][0-9]{0,8}$/;
type DebugResult = {
  identifier: string;
  linearUrl: string;
  delegated: boolean;
  pawsUrl?: string | null;
  sessionStartedAt?: number | null;
  phase?: { phase: string; provider: string | null; since: number; detail: string | null } | null;
};

function testIssueSession(result: DebugResult) {
  if (result.sessionStartedAt == null || !Number.isFinite(result.sessionStartedAt)) return "";
  const date = new Date(result.sessionStartedAt);
  if (!Number.isFinite(date.getTime())) return "";
  return `<p class="sub">Paws session started <time datetime="${date.toISOString()}">${esc(date.toLocaleString())}</time>. An existing run or heartbeat does not prove a fresh install.</p>`;
}

function testIssueLinks(result: DebugResult) {
  let linear = "";
  try {
    const target = new URL(result.linearUrl);
    if (target.origin === "https://linear.app" && !target.username && !target.password)
      linear = `<a class="btn" href="${esc(target.href)}" target="_blank" rel="noopener noreferrer">Open in Linear</a>`;
  } catch (error) {
    journalCaught(error, "workspace-debug.debug-link", null);
  }
  const issuePath = dashboardIssuePath(result.identifier);
  const paws =
    TEST_IDENTIFIER.test(result.identifier) && result.pawsUrl === issuePath
      ? `<a class="btn" href="${esc(issuePath)}">Open Paws issue</a>`
      : "";
  return `<div class="row flex-wrap">${linear}${paws}</div>`;
}

function testIssueStatus(result: DebugResult) {
  const phase = result.phase;
  if (!phase)
    return result.delegated
      ? "Delegated to Paws. No Issue VM lifecycle has been reported yet."
      : "Not delegated to Paws. Open the issue in Linear and choose Delegate to Paws, then refresh status here.";
  const provider = phase.provider ? ` · ${issueVmProviderLabel(phase.provider)}` : "";
  const elapsed = Number.isFinite(phase.since)
    ? ` · ${durationLabel(Math.max(0, Date.now() - phase.since))}`
    : "";
  return esc(`${issueVmPhaseLabel(phase.phase)}${provider}${elapsed}`);
}

export function createDebugSettings() {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let availability: "loading" | "enabled" | "disabled" | "error" = "loading";
  let problem: string | null = null;
  let debugIdentifier = "";
  let debugResult: DebugResult | null = null;
  let debugBusy = false;
  // Invalidates responses both across edits and when mounting another view.
  let debugCheck = 0;
  let debugMount = 0;
  const admin = () => settingsAreEditable();
  const section = (title: string, body: string, id = "") =>
    `<section class="settings-section${id ? ` scroll-mt-28" id="${id}` : ""}"><div class="settings-label"><h2>${title}</h2></div><div class="col min-w-0">${body}</div></section>`;
  const debugSection = () =>
    availability === "enabled"
      ? section(
          "Test an issue VM",
          `<p class="sub">Staging only. Use a fresh disposable test issue for each verification. Check it here, then delegate it to Paws from Linear using your own account. That uses the normal issue path and may create a billable VM. Checking or refreshing status here does not start a VM.</p>
          <form data-vm-debug class="col">
            <div class="settings-field"><label for="issue-vm-test-identifier">Linear test issue</label><input id="issue-vm-test-identifier" name="identifier" type="text" placeholder="TEST-123" autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="26" value="${esc(debugIdentifier)}" required></div>
            <div class="row"><button class="btn primary" type="submit"${debugBusy ? " disabled" : ""}>${debugBusy ? "Checking…" : debugResult ? "Refresh status" : "Check test issue"}</button></div>
          </form>
          <div class="col min-w-0" aria-live="polite" aria-busy="${debugBusy}">
            ${problem ? `<p class="settings-message err" role="alert">${esc(problem)}</p>` : ""}
            ${debugResult ? `<p><strong>${esc(debugResult.identifier)}</strong> · ${testIssueStatus(debugResult)}</p>${debugResult.phase?.detail ? `<p class="sub">${esc(debugResult.phase.detail)}</p>` : ""}${testIssueSession(debugResult)}${testIssueLinks(debugResult)}` : ""}
          </div>`,
          "issue-vm-debug",
        )
      : section(
          "Test an issue VM",
          availability === "loading"
            ? '<p class="sub" role="status">Checking whether diagnostics are available…</p>'
            : availability === "disabled"
              ? '<p class="sub">Issue VM diagnostics are not enabled for this workspace.</p>'
              : '<p class="settings-message err" role="alert">Could not check diagnostics availability. Reload this page to try again.</p>',
        );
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
    if (!TEST_IDENTIFIER.test(identifier)) {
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
