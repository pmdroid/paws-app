import { journalCaught } from "../journal";
import { esc } from "./format";
import { initializeIssueViewPreference } from "./issue-view-preference";
import { initializeLinearSettings } from "./linear-settings";
import { initializeMcpConnections } from "./mcp-connections-settings";
import { settingsFacts } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import { initializeWorkspaceAttribution } from "./workspace-attribution";

export type SignedInAccount = {
  user?: { name: string; email: string } | null;
  role: string;
  workspace: string;
  csrfToken: string;
  /** Linear updates and the Linear wording only apply while people sign in with Linear. */
  linear: boolean;
};

function signedInMarkup(account: SignedInAccount): string {
  const source = account.linear ? "Linear" : "GitHub";
  const role = account.role.charAt(0).toUpperCase() + account.role.slice(1);
  const facts: [string, string][] = [["Role", `${esc(role)} in ${esc(account.workspace)}`]];
  if (account.user?.email) facts.unshift(["Email", esc(account.user.email)]);
  if (account.user?.name) facts.unshift(["Name", esc(account.user.name)]);
  return `${settingsSection(`${source} account`)}${settingsRow(
    {
      label: "Signed in as",
      hint: account.linear
        ? "The Linear account Paws uses for your delegated issues."
        : "The GitHub account you sign in to Paws with.",
    },
    `<div class="settings-account-facts">${settingsFacts(facts)}</div><button class="btn" type="button" id="workspace-signout">Sign out</button><p id="workspace-feedback" class="ds-hint empty:hidden" role="status"></p>`,
  )}`;
}

/** Fills Settings › Your account for the person who signed in. */
export function initializeAccountSettings(
  root: HTMLElement,
  account: SignedInAccount,
  signOut: () => Promise<void>,
): void {
  const section = document.createElement("section");
  renderMarkup(section, `<div>${signedInMarkup(account)}</div>`);
  root.append(section);
  const feedback = section.querySelector<HTMLElement>("#workspace-feedback")!;
  section.querySelector("#workspace-signout")!.addEventListener("click", () => {
    feedback.textContent = "";
    void signOut().catch((error: unknown) => {
      journalCaught(error, "account-settings.signOut", null);
      feedback.textContent = error instanceof Error ? error.message : "Sign-out failed. Try again.";
    });
  });
  initializeWorkspaceAttribution(root, account.csrfToken);
  if (account.linear) initializeLinearSettings(root, account.csrfToken, account.role === "admin");
  initializeIssueViewPreference(root);
  initializeMcpConnections(root, account.csrfToken);
}
