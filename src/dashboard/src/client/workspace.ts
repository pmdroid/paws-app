import { initializeAccountSettings, initializeTrackers } from "./account-settings";
import { clearAllTextDrafts } from "./draft-store";
import { setWorkspaceReader } from "./workspace-identity";
import { initializeIssueViewPreference } from "./issue-view-preference";
import { journalCaught } from "../journal";
import { setSettingsAdmin, type SettingsPage } from "./settings-pages";
import { renderMarkup } from "./theme";
import { initializeWorkspaceAttribution } from "./workspace-attribution";
import { initializeWorkspaceGitHub } from "./workspace-github";
import { DASHBOARD_PATH } from "../../../dashboard-links";
import { clearSettingsLoads, settingsPageShown } from "./settings-loads";
import { renderSetupScreen, TWO_ROLE_REQUIREMENT } from "./setup-screen";
import { errorBanner } from "./page-states";
import { latestDoctorChecks } from "./doctor-checks";
import { mountSecretRotations } from "./secret-rotation";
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
  /* Invariant: A local Paws has one owner and no sign-in. The server stores it, so nothing here guesses it from a missing route. */
  mode?: "local" | "connected";
  /* Invariant: How people sign in: with Linear, or with GitHub when Paws runs without Linear. Null on a local Paws. */
  signIn?: "linear" | "github" | null;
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
    for (
      let attempt = 0;
      response.status === 503 && location.search.includes("connecting=1") && attempt < 40;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      response = await fetch("/api/auth/session", { cache: "no-store" });
    }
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
      onboarding?: boolean;
      configured?: boolean;
      reconnect?: boolean;
      signIn?: "linear" | "github";
      linearMissing?: boolean;
    } | null;
    const onboarding = state?.onboarding === true;
    const reconnect = state?.reconnect === true;
    const configured = state?.configured !== false;
    const reason = new URLSearchParams(location.search).get("onboarding");
    const messages: Record<string, string> = {
      "admin-required":
        "A Linear workspace admin needs to authorize Paws. Sign in with an admin account to continue.",
      "workspace-mismatch":
        "Choose the same Linear workspace for sign-in and app authorization. Try again.",
      "already-connected": "This server is already connected. Sign in to open your workspace.",
      failed: "Linear authorization was not completed. Try again.",
    };
    const error = reason ? messages[reason] : undefined;
    document.body.classList.add("paws-login");
    setLoginLayout(true);
    const content = document.querySelector("#page-content");
    rememberSignInReturn();
    const evidence = /^(?:\/dashboard)?\/evidence\/[^/]+\/?$/.test(location.pathname);
    if (state?.signIn === "github") {
      if (content !== null)
        renderMarkup(
          content,
          `<section class="login-panel"><h1>${evidence ? "Sign in to view this evidence" : "Sign in to Paws"}</h1><p class="setup-lede">Use the GitHub account a workspace admin invited.</p>${configured ? '<a class="btn primary" href="/auth/github">Sign in with GitHub</a>' : '<p role="status">The Paws server needs its GitHub App credentials. Ask the server operator to configure them, then reload this page.</p>'}</section>`,
        );
      if (root !== null) root.hidden = true;
      return false;
    }
    if (state?.linearMissing === true) {
      if (content !== null)
        renderMarkup(
          content,
          `<section class="login-panel"><h1>Sign-in needs the Linear plugin</h1><p class="setup-lede">People sign in to this Paws with Linear, but its Linear plugin isn't running.</p><p role="status">On the Paws server, run <code>paws plugin install &lt;file&gt;</code> and restart Paws. To get in before that, an admin runs <code>paws admin-link</code> there.</p></section>`,
        );
      if (root !== null) root.hidden = true;
      return false;
    }
    const heading = reconnect
      ? "Reconnect Linear"
      : onboarding
        ? "Connect your workspace"
        : evidence
          ? "Sign in to view this evidence"
          : "Sign in to Paws";
    const lead = reconnect
      ? "Linear access was revoked. Sign in as a workspace admin and authorize Paws again to reconnect."
      : onboarding
        ? "Sign in with Linear, authorize Paws for your workspace, then connect GitHub and a runner. A Linear workspace admin needs to complete this first step."
        : evidence
          ? "Use your Linear account to see this Closeout video or screenshot. Paws opens this link again after you sign in."
          : "Use your Linear account to open your workspace.";
    if (content !== null)
      renderMarkup(
        content,
        `<section class="login-panel"><h1>${heading}</h1><p class="setup-lede">${lead}</p>${error ? errorBanner(error) : ""}${configured ? '<a class="btn primary" href="/auth/linear">Sign in with Linear</a>' : '<p role="status">The Paws server needs its Linear app credentials. Ask the server operator to configure them, then reload this page.</p>'}${evidence || reconnect ? "" : `<p class="login-note">${TWO_ROLE_REQUIREMENT}</p>`}</section>`,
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
  const linear = !local && session.signIn !== "github";
  setWorkspaceReader(
    JSON.stringify([session.userId ?? null, session.workspaceId, session.role]),
    !linear,
  );
  signedInWorkspace =
    session.workspaces.find((workspace) => workspace.id === session.workspaceId)?.name ?? null;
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
        linear,
        workspace: named,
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
  if (local) {
    renderMarkup(
      root,
      `<div id="account-settings" data-settings-page="account"></div>${session.codeHostMissing ? GITHUB_MISSING : ""}`,
    );
    const account = root.querySelector<HTMLElement>("#account-settings")!;
    initializeTrackers(account, session.csrfToken);
    if (!session.codeHostMissing) {
      initializeWorkspaceAttribution(account, session.csrfToken, "owner");
      initializeWorkspaceGitHub(root, session.csrfToken, false, true);
    }
    initializeIssueViewPreference(account);
    showWorkspaceSettingsPage(page());
    return true;
  }
  renderMarkup(
    root,
    `<div id="account-settings" data-settings-page="account"></div>${linear ? linearConnectionMarkup(named, linearRuns) : ""}${session.codeHostMissing ? GITHUB_MISSING : ""}`,
  );
  initializeAccountSettings(
    root.querySelector<HTMLElement>("#account-settings")!,
    { ...session, workspace: named, linear },
    () => signOut(session.csrfToken),
  );
  if (session.role === "admin") {
    if (linear && linearRuns) initializeLinearRotations(root, session.csrfToken);
    if (!session.codeHostMissing) initializeWorkspaceGitHub(root, session.csrfToken, linear);
  }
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

const LINEAR_ENVIRONMENT = [
  ["linear-client", ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET"]],
  ["linear-webhook", ["LINEAR_WEBHOOK_SECRET"]],
] as const;

function initializeLinearRotations(root: HTMLElement, csrfToken: string) {
  const section = root.querySelector("#workspace-linear-integration");
  const rotations = mountSecretRotations(section, csrfToken, [
    {
      id: "linear-client",
      label: "OAuth client",
      path: "/api/settings/linear-client",
      fields: [
        { name: "clientSecret", label: "New client secret" },
        { name: "clientId", label: "New client ID, if it changed", optional: true, plain: true },
      ],
    },
    {
      id: "linear-webhook",
      label: "Webhook secret",
      path: "/api/settings/linear-client/webhook-secret",
      fields: [{ name: "webhookSecret", label: "New webhook secret" }],
    },
  ]);
  const sync = () => {
    if (!rotations.container.isConnected)
      return document.removeEventListener("paws:doctor-checks", sync);
    for (const [name, variables] of LINEAR_ENVIRONMENT) {
      const check = latestDoctorChecks().find((entry) => entry.name === name);
      if (check?.ok && /\benvironment\b/.test(check.detail))
        rotations.setVariables(name, [...variables]);
    }
  };
  document.addEventListener("paws:doctor-checks", sync);
  sync();
}

export function linearConnectionMarkup(name: string, runs = true): string {
  return `<section data-settings-page="integrations" id="workspace-linear-integration">${settingsSection("Linear")}${settingsRow(
    { label: "Connection", hint: "Work, planning and questions stay in Linear." },
    runs
      ? settingsStatus("ok", `Connected · ${name}`)
      : settingsStatus("attention", "The Linear plugin isn't running"),
  )}</section>`;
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
