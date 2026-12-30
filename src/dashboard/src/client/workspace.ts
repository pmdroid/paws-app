import { clearGuide, renderInvitation, initializeGuide, type GuideProgress } from "./onboarding";
import { initializeAccountSettings } from "./account-settings";
import type { ViewStatus } from "./issue-tracker";
import { initializeConnections } from "./connections-settings";
import { clearAllTextDrafts } from "./draft-store";
import { setWorkspaceReader } from "./workspace-identity";
import { loadPersonalAppearance } from "./appearance";
import { journalCaught } from "../journal";
import { setSettingsAdmin, setPersonalAgents, type SettingsPage } from "./settings-pages";
import { renderMarkup } from "./theme";
import type { CodeHostGuide } from "../../../plugins";
import { setRunningCodeHost } from "./running-code-host";
import { DASHBOARD_PATH } from "../../../dashboard-links";
import { clearSettingsLoads, settingsPageShown } from "./settings-loads";
import { renderSetupScreen } from "./setup-screen";
import { errorBanner } from "./page-states";

type BrowserSession = {
  workspacePays?: boolean;
  projects?: boolean;
  codeHostMissing?: boolean;
  userId?: string;
  role: string;
  user?: { name: string; email: string } | null;
  workspaceId: string;
  csrfToken: string;
  workspaces: { id: string; name: string; role: string }[];
  setup?: { complete: boolean };
  onboarding?: GuideProgress | null;
  commitCredit?: string | null;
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

export async function initializeWorkspaceAccess(
  page: () => SettingsPage | null,
  summary?: (value: ViewStatus) => void,
): Promise<boolean> {
  let ready = false;
  try {
    ready = await loadWorkspaceAccess(page, summary);
    return ready;
  } finally {
    if (!ready) {
      setWorkspaceReader("");
      loadPersonalAppearance();
      signedInWorkspace = null;
      setSettingsAdmin(false);
    }
  }
}

async function loadWorkspaceAccess(
  page: () => SettingsPage | null,
  summary?: (value: ViewStatus) => void,
): Promise<boolean> {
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
  if (!response.ok) clearGuide();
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
      renderInvitation(content, {
        configured,
        evidence,
        prompt: "Use the GitHub account a workspace admin invited.",
        signIn: "Sign in with GitHub",
        href: "/auth/github",
        failure:
          "The Paws server needs its GitHub App credentials. Ask the server operator to configure them, then reload this page.",
      });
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
    local,
    session.projects === true && session.role === "admin",
  );
  signedInWorkspace =
    session.workspaces.find((workspace) => workspace.id === session.workspaceId)?.name ?? null;
  setRunningCodeHost(session.codeHost, session.mode === "local");
  setSettingsAdmin(session.role === "admin");
  setPersonalAgents(session.workspacePays !== true, true);
  loadPersonalAppearance();
  const named = signedInWorkspace ?? "Workspace";
  const csrf = document.querySelector('meta[name="paws-csrf"]');
  csrf?.setAttribute("content", session.csrfToken);
  initializeGuide(session.onboarding, {
    role: session.role === "admin" ? "admin" : "member",
    workspaceId: session.workspaceId,
    name: named,
    local,
    user: session.user?.name || "Your account",
    handle:
      session.user?.email?.match(/^\d+\+([a-z0-9-]+)@users\.noreply\.github\.com$/i)?.[1] ?? null,
    credit: session.commitCredit,
    csrf: session.csrfToken,
  });
  if (session.onboarding === undefined && session.setup?.complete === false) {
    setLoginLayout(true);
    if (root !== null) root.hidden = true;
    const content = document.querySelector<HTMLElement>("#page-content");
    if (content !== null)
      renderSetupScreen(content, {
        admin: session.role === "admin",
        csrfToken: session.csrfToken,
        host: session.codeHost,
        step: (step) => summary?.({ tone: "accent", label: "Step " + step + " of 3" }),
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
    '<div id="account-settings" data-settings-page="account"></div><div id="connections-settings" data-settings-page="connections"></div>',
  );
  const account = root.querySelector<HTMLElement>("#account-settings")!;
  initializeConnections(root.querySelector<HTMLElement>("#connections-settings")!, {
    summary,
    csrfToken: session.csrfToken,
    local,
    codeHostMissing: session.codeHostMissing === true,
  });
  initializeAccountSettings(account, { ...session, workspace: named, local }, () =>
    signOut(session.csrfToken),
  );
  showWorkspaceSettingsPage(page());
  return true;
}

export function showWorkspaceSettingsPage(page: SettingsPage | null): void {
  for (const section of document.querySelectorAll<HTMLElement>(
    "#workspace-access [data-settings-page]",
  ))
    section.hidden = section.dataset.settingsPage !== page;
  settingsPageShown(page);
}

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
  for (const selector of ["#top", "#banner", "#issue-start", "#new-work"]) {
    const element = document.querySelector<HTMLElement>(selector);
    if (element) element.hidden = login;
  }
}
