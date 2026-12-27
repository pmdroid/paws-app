import { journalCaught } from "../journal";
import { esc } from "./format";
import { initializeIssueViewPreference } from "./issue-view-preference";
import { initializeLinearSettings } from "./linear-settings";
import { initializeMcpConnections } from "./mcp-connections-settings";
import { loadWhenShown } from "./settings-loads";
import { Bot, ChevronRight, SlidersHorizontal, ShieldCheck } from "lucide-react";
import { routeHref } from "./route";
import { icon, actionStyle } from "./work-pages";
import {
  ownSettingsPages,
  isWorkspacePage,
  settingsPageRoute,
  type SettingsPage,
} from "./settings-pages";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import { initializeWorkspaceAttribution } from "./workspace-attribution";

export type SignedInAccount = {
  user?: { name: string; email: string } | null;
  role: string;
  workspace: string;
  csrfToken: string;
};

function signedInMarkup(account: SignedInAccount): string {
  const role = account.role.charAt(0).toUpperCase() + account.role.slice(1);
  const name = account.user?.name || account.user?.email || "GitHub account";
  const link = (page: SettingsPage, title: string, sub = "") =>
    `<a class="adm-row" href="${routeHref(settingsPageRoute(page))}">${icon(page === "agent-accounts" ? Bot : SlidersHorizontal)}<div class="adm-copy"><b>${esc(title)}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</div>${icon(ChevronRight)}</a>`;
  return `<div data-design-primitive><div><section><h2>Signed in with GitHub</h2><div class="adm-person"><span class="adm-avatar">${esc(
    name
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0])
      .join("")
      .toUpperCase(),
  )}</span><span class="adm-copy"><b>${esc(name)}</b><small>${esc(account.user?.email ?? "")}</small></span></div>
 <div class="adm-row">${icon(ShieldCheck)}<span class="adm-copy"><b>Workspace role</b><small>${esc(account.workspace)}</small></span>${esc(role)}</div></section>
 <section><h2>Agents</h2>${link("agent-accounts", "Agent accounts", "Manage sign-ins and credentials")}${link("agents", "Workspace defaults", "Implementer and reviewer")}</section>
 ${
   account.role === "admin"
     ? ""
     : `<section><h2>Workspace</h2>${ownSettingsPages()
         .filter((p) => isWorkspacePage(p.id) && p.id !== "agents")
         .map((p) => link(p.id, p.name))
         .join("")}</section>`
 }
 <section><button ${actionStyle("outline")} type="button" id="workspace-signout">Sign out</button><p id="workspace-feedback" role="status"></p></section></div></div>`;
}

export function initializeAccountSettings(
  root: HTMLElement,
  account: SignedInAccount,
  signOut: () => Promise<void>,
): void {
  const section = document.createElement("aside");
  section.className = "adm-profile";
  renderMarkup(section, signedInMarkup(account));
  root.append(section);
  const feedback = section.querySelector<HTMLElement>("#workspace-feedback")!;
  section.querySelector("#workspace-signout")!.addEventListener("click", () => {
    feedback.textContent = "";
    void signOut().catch((error: unknown) => {
      journalCaught(error, "account-settings.signOut", null);
      feedback.textContent = error instanceof Error ? error.message : "Sign-out failed. Try again.";
    });
  });
  initializeTrackers(root, account.csrfToken, account.role === "admin");
  initializeWorkspaceAttribution(root, account.csrfToken);
  initializeIssueViewPreference(root);
  initializeMcpConnections(root, account.csrfToken);
}

type Tracker = { source: string; label: string; linked: boolean };
export function initializeTrackers(root: HTMLElement, csrf: string, admin?: boolean) {
  let updatesShown = false;
  const section = document.createElement("section");
  section.hidden = true;
  root.append(section);
  const path = "/api/settings/issue-sources";
  const outcome = new URLSearchParams(window.location.search).get("tracker");
  const notice = outcome === "failed" ? "Tracker sign-in failed. Try again." : "";
  async function load(message = notice) {
    const response = await fetch(path + "/identities", { cache: "no-store" });
    if (!response.ok) throw new Error();
    const { sources }: { sources: Tracker[] } = await response.json();
    if (
      admin !== undefined &&
      !updatesShown &&
      sources.some((tracker) => tracker.source === "linear")
    ) {
      initializeLinearSettings(root, csrf, admin);
      updatesShown = true;
    }
    section.hidden = !sources.length && !message;
    let rows = settingsSection("Tracker accounts");
    for (const { source, label, linked } of sources) {
      const hint = linked
        ? "Linked to your account."
        : "Sign in to let Paws recognize issues you delegate.";
      const action = linked ? "unlink" : "link";
      const text = (linked ? "Unlink " : "Link ") + label;
      rows += settingsRow(
        { label, hint },
        `<button class="btn" type="button" data-tracker="${esc(source)}" value="${action}">${esc(text)}</button>`,
      );
    }
    renderMarkup(
      section,
      `${rows}<p class="ds-hint empty:hidden" role="status">${esc(message)}</p>`,
    );
  }
  async function change(button: HTMLButtonElement) {
    button.disabled = true;
    const feedback = section.querySelector<HTMLElement>('[role="status"]')!;
    feedback.textContent = "";
    try {
      const endpoint = `${path}/${encodeURIComponent(button.dataset.tracker!)}/${button.value}`;
      const response = await fetch(endpoint, { method: "POST", headers: { "x-paws-csrf": csrf } });
      const data = await response.json();
      if (!response.ok)
        feedback.textContent = data.error ?? "Could not update your tracker account.";
      else if (button.value === "unlink") await load("Tracker account unlinked.");
      else {
        const url = new URL(data.redirect);
        if (url.protocol !== "https:") throw new Error();
        window.location.assign(url.href);
      }
    } catch {
      feedback.textContent = "Could not update your tracker account. Try again.";
    } finally {
      button.disabled = false;
    }
  }
  section.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-tracker]");
    if (button) void change(button);
  });
  loadWhenShown("account", () => {
    void load().catch(() => {
      section.hidden = false;
      section.textContent = "Tracker accounts could not be loaded. Reload to try again.";
    });
  });
}
