import { journalCaught } from "../journal";
import { esc } from "./format";
import { AppearanceChoices } from "./appearance";
import { createElement } from "react";
import { AccountSummary } from "./account-summary";
import { onSettingsVisit } from "./settings-loads";
import { actionStyle } from "./work-pages";
import { renderMarkup } from "./theme";

export type SignedInAccount = {
  user?: { name: string; email: string } | null;
  role: string;
  workspace: string;
  csrfToken: string;
  local: boolean;
};

function signedInMarkup(account: SignedInAccount): string {
  const role = account.role.charAt(0).toUpperCase() + account.role.slice(1);
  const name = account.user?.name || account.user?.email || "GitHub account";
  const initials = name
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();
  return `<div data-design-primitive><h2>Signed in with GitHub</h2>
  <div class="adm-person"><span class="adm-avatar" aria-hidden="true">${esc(initials)}</span>
  <span class="adm-copy"><b>${esc(name)}</b><small>${esc(account.user?.email ?? "")}</small></span>
  <span class="account-role">${esc(account.workspace)} · ${esc(role)}</span>
  <button ${actionStyle("outline")} type="button" id="workspace-signout">Sign out</button></div>
  <p class="empty:hidden" id="workspace-feedback" role="status"></p></div>`;
}

export function initializeAccountSettings(
  root: HTMLElement,
  account: SignedInAccount,
  signOut: () => Promise<void>,
): void {
  if (!account.local) {
    const section = document.createElement("section");
    section.className = "account-identity";
    renderMarkup(section, signedInMarkup(account));
    root.append(section);
    const feedback = section.querySelector<HTMLElement>("#workspace-feedback")!;
    section.querySelector("#workspace-signout")!.addEventListener("click", () => {
      feedback.textContent = "";
      void signOut().catch((error: unknown) => {
        journalCaught(error, "account-settings.signOut", null);
        feedback.textContent =
          error instanceof Error ? error.message : "Sign-out failed. Try again.";
      });
    });
  }
  const summary = document.createElement("div");
  summary.setAttribute("data-design-primitive", "");
  root.append(summary);
  onSettingsVisit("account", (shown) =>
    renderMarkup(summary, shown ? createElement(AccountSummary, { local: account.local }) : ""),
  );
  const appearance = document.createElement("section");
  appearance.className = "adm-appearance";
  renderMarkup(appearance, createElement(AppearanceChoices));
  root.append(appearance);
}
