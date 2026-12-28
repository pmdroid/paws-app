import { initializeAccountSettings } from "./account-settings";
import { initializeConnections, initializeWorkspaceUpdates } from "./connections-settings";
import { clearAllTextDrafts } from "./draft-store";
import { setWorkspaceReader } from "./workspace-identity";
import { initializeIssueViewPreference } from "./issue-view-preference";
import { journalCaught } from "../journal";
import { setSettingsAdmin, type SettingsPage } from "./settings-pages";
import { renderMarkup } from "./theme";
import type { CodeHostGuide } from "../../../plugins";
import { setRunningCodeHost } from "./code-host-page";
import { initializeWorkspaceGitHub } from "./workspace-github";
import { DASHBOARD_PATH } from "../../../dashboard-links";
import { clearSettingsLoads, settingsPageShown } from "./settings-loads";
import { renderSetupScreen } from "./setup-screen";
import { errorBanner } from "./page-states";
import { routeHref } from "./route";
import { settingsButtons } from "./settings-forms";
import { settingsStatus } from "./settings-markup";
import { settingsRow, settingsSection } from "./ui/design-markup";

type BrowserSession = {
  linearMissing?: boolean;
  codeHostMissing?: boolean;
  userId?: string;
  role: string;
  user?: { name: string; email: string } | null;
  workspaceId: string;
  csrfToken: string;
  workspaces: { id: string; name: string; role: string }[];
  setup?: { complete: boolean };
  codeHost?: CodeHostGuide;
  /* Invariant: A local Paws has one owner and no sign-in. The server stores it, so nothing here guesses it from a missing route. */
  mode?: "local" | "connected";
};

const SIGN_IN_RETURN = "paws.signInReturn";

let signedInWorkspace: string | null = null;

export { workspaceReader, workspaceUserId } from "./workspace-identity";

/* Invariant: The name of the signed-in reader's workspace, or null without workspace sign-in. */
export function workspaceName(): string | null {
  return signedInWorkspace;
}

// Why: Sign-in always lands on the overview, so the page a signed-out reader opened is kept here.
function rememberSignInReturn(): void {
  const path = `${location.pathname}${location.search}${location.hash}`;
  try {
    if (location.pathname.replace(/\/+$/, "") === DASHBOARD_PATH || location.pathname === "/")
      sessionStorage.removeItem(SIGN_IN_RETURN);
    else sessionStorage.setItem(SIGN_IN_RETURN, path);
  } catch (caughtError1) {
    journalCaught(caughtError1, "workspace.rememberSignInReturn.replace", null);
  }
}

export function takeSignInReturn(): string | null {
  try {
    const path = sessionStorage.getItem(SIGN_IN_RETURN);
    sessionStorage.removeItem(SIGN_IN_RETURN);
    return path?.startsWith("/") && !path.startsWith("//") ? path : null;
  } catch (caughtError2) {
    journalCaught(caughtError2, "workspace.takeSignInReturn.getItem", null);
    return null;
  }
}

export async function initializeWorkspaceAccess(page: () => SettingsPage | null): Promise<boolean> {
  let ready = false;
  try {
    ready = await loadWorkspaceAccess(page);
    return ready;
  } finally {
    if (!ready) {
      setWorkspaceReader("");
      signedInWorkspace = null;
      setSettingsAdmin(false);
    }
  }
}

async function loadWorkspaceAccess(page: () => SettingsPage | null): Promise<boolean> {
  const root = document.querySelector<HTMLElement>("#workspace-access");
  let response: Response;
  try {
    response = await fetch("/api/auth/session", { cache: "no-store" });
  } catch (caughtError3) {
    journalCaught(caughtError3, "workspace.initializeWorkspaceAccess.fetch", null);
    if (root !== null) {
      root.hidden = false;
      renderMarkup(root, errorBanner("Paws could not be reached.", "Reload to try again."));
    }
    return false;
  }
  if (response.status === 401 || response.status === 403) {
    clearAllTextDrafts();
    const state = (await response.json().catch((caughtError4) => {
      journalCaught(caughtError4, "workspace.initializeWorkspaceAccess.json", null);
      return null;
    })) as {
      configured?: boolean;
    } | null;
    const configured = state?.configured !== false;
    document.body.classList.add("paws-login");
    setLoginLayout(true);
    const content = document.querySelector("#page-content");
    rememberSignInReturn();
    const evidence = /^(?:\/dashboard)?\/evidence\/[^/]+\/?$/.test(location.pathname);
    if (content !== null)
      renderMarkup(
        content,
        `<section class="login-panel"><h1>${evidence ? "Sign in to view this evidence" : "Sign in to Paws"}</h1><p class="setup-lede">Use the GitHub account a workspace admin invited.</p>${configured ? '<a class="btn primary" href="/auth/github">Sign in with GitHub</a>' : '<p role="status">The Paws server needs its GitHub App credentials. Ask the server operator to configure them, then reload this page.</p>'}</section>`,
      );
    if (root !== null) root.hidden = true;
    return false;
  }
  if (!response.ok) {
    if (root !== null) {
      root.hidden = false;
      renderMarkup(
        root,
        `${errorBanner("Workspace access could not be checked.", "Reload to try again.")}<button class="btn" id="workspace-signout">Sign out</button>`,
      );
      root.querySelector("#workspace-signout")?.addEventListener("click", () => {
        const csrf =
          document.querySelector('meta[name="paws-csrf"]')?.getAttribute("content") ?? "";
        void signOut(csrf).catch((caughtError5) => {
          journalCaught(caughtError5, "workspace.initializeWorkspaceAccess.signOut", null);
          root.querySelector(".page-error > span")!.textContent =
            "Sign-out failed. Reload to try again.";
        });
      });
    }
    return false;
  }
  const session = (await response.json()) as BrowserSession;
  const local = session.mode === "local";
  setWorkspaceReader(
    JSON.stringify([session.userId ?? null, session.workspaceId, session.role]),
    true,
  );
  signedInWorkspace =
    session.workspaces.find((workspace) => workspace.id === session.workspaceId)?.name ?? null;
  setRunningCodeHost(session.codeHost, session.mode === "local");
  const linearRuns = session.linearMissing !== true;
  setSettingsAdmin(session.role === "admin", linearRuns);
  const named = signedInWorkspace ?? "Workspace";
  const csrf = document.querySelector('meta[name="paws-csrf"]');
  csrf?.setAttribute("content", session.csrfToken);
  if (session.setup?.complete === false) {
    setLoginLayout(true);
    if (root !== null) root.hidden = true;
    const content = document.querySelector<HTMLElement>("#page-content");
    if (content !== null)
      renderSetupScreen(content, {
        admin: session.role === "admin",
        csrfToken: session.csrfToken,
        host: session.codeHost,
        signOut: () => signOut(session.csrfToken),
      });
    return false;
  }
  document.body.classList.remove("paws-login");
  setLoginLayout(false);
  if (root === null) return true;
  clearSettingsLoads();
  root.hidden = false;
  root.dataset.loaded = "true";
  root.dataset.workspace = "true";
  root.className = "flex min-w-0 flex-col gap-8";
  renderMarkup(
    root,
    `<div id="account-settings" data-settings-page="account"></div><div id="connections-settings" data-settings-page="connections"></div>${session.codeHostMissing ? GITHUB_MISSING : ""}`,
  );
  const account = root.querySelector<HTMLElement>("#account-settings")!;
  initializeConnections(root.querySelector<HTMLElement>("#connections-settings")!, {
    csrfToken: session.csrfToken,
    local,
    codeHostMissing: session.codeHostMissing === true,
  });
  if (local) initializeIssueViewPreference(account);
  else
    initializeAccountSettings(account, { ...session, workspace: named }, () =>
      signOut(session.csrfToken),
    );
  const admin = session.role === "admin";
  if ((local || admin) && !session.codeHostMissing)
    initializeWorkspaceGitHub(root, session.csrfToken, session.codeHost, local);
  if (admin && !local) initializeWorkspaceUpdates(root, session.csrfToken);
  showWorkspaceSettingsPage(page());
  return true;
}

export function showWorkspaceSettingsPage(page: SettingsPage | null): void {
  for (const section of document.querySelectorAll<HTMLElement>(
    "#workspace-access [data-settings-page]",
  ))
    section.hidden =
      section.dataset.settingsPage !== page &&
      !(page === "agent-accounts" && section.id === "account-settings");
  document
    .querySelector("#account-settings")
    ?.classList.toggle("profile-only", page === "agent-accounts");
  settingsPageShown(page);
}

const GITHUB_MISSING = `<section data-settings-page="integrations" id="workspace-github-integration">${settingsSection("GitHub")}${settingsRow(
  {
    label: "GitHub App",
    hint: "Install or update the GitHub plugin and restart Paws. Then you can connect the GitHub App here.",
  },
  `${settingsStatus("attention", "The GitHub plugin isn't running")}${settingsButtons(`<a class="btn primary" href="${routeHref({ view: "workspace", page: "plugins" })}">Open Plugins</a>`)}`,
)}</section>`;

async function signOut(csrfToken: string) {
  const response = await fetch("/api/auth/logout", {
    method: "POST",
    headers: { "x-paws-csrf": csrfToken },
  });
  if (!response.ok) throw new Error("Sign-out failed. Reload to try again.");
  clearAllTextDrafts();
  location.reload();
}

function setLoginLayout(login: boolean): void {
  for (const selector of ["#top", "#banner", "#linear-session-start", "#new-work"]) {
    const element = document.querySelector<HTMLElement>(selector);
    if (element) element.hidden = login;
  }
}
