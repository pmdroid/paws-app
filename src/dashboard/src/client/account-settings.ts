import { journalCaught } from "../journal";
import { esc } from "./format";
import { initializeIssueViewPreference } from "./issue-view-preference";
import { Bot, ChevronRight, Cpu, Link2, SlidersHorizontal, ShieldCheck } from "lucide-react";
import { routeHref } from "./route";
import { icon, actionStyle } from "./work-pages";
import {
  ownSettingsPages,
  isWorkspacePage,
  settingsPageRoute,
  type SettingsPage,
} from "./settings-pages";
import { renderMarkup } from "./theme";

export type SignedInAccount = {
  user?: { name: string; email: string } | null;
  role: string;
  workspace: string;
  csrfToken: string;
};

function signedInMarkup(account: SignedInAccount): string {
  const role = account.role.charAt(0).toUpperCase() + account.role.slice(1);
  const name = account.user?.name || account.user?.email || "GitHub account";
  const link = (page: SettingsPage, title: string, sub = "", glyph = SlidersHorizontal) =>
    `<a class="adm-row" href="${routeHref(settingsPageRoute(page))}">${icon(glyph)}<div class="adm-copy"><b>${esc(title)}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</div>${icon(ChevronRight)}</a>`;
  return `<div data-design-primitive><div><section><h2>Signed in with GitHub</h2><div class="adm-person"><span class="adm-avatar">${esc(
    name
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0])
      .join("")
      .toUpperCase(),
  )}</span><span class="adm-copy"><b>${esc(name)}</b><small>${esc(account.user?.email ?? "")}</small></span></div>
 <div class="adm-row">${icon(ShieldCheck)}<span class="adm-copy"><b>Workspace role</b><small>${esc(account.workspace)}</small></span>${esc(role)}</div></section>
 <section><h2>Agents</h2>${link("agent-accounts", "Agent accounts", "Manage sign-ins and credentials", Bot)}</section>
 <section><h2>Services</h2>${link("connections", "Connections", "Trackers, your code host and MCP clients", Link2)}${link("vm-costs", "VM costs", "Your cloud VM spend and monthly limit", Cpu)}</section>
 ${
   account.role === "admin"
     ? ""
     : `<section><h2>Workspace</h2>${ownSettingsPages()
         .filter((p) => isWorkspacePage(p.id))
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
  initializeIssueViewPreference(root);
}
