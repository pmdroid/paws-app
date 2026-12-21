import { clearRepositorySettings } from "./repository-settings";
import { journalCaught } from "../journal";
import { setSettingsAdmin, type SettingsPage } from "./settings-pages";
import { renderMarkup } from "./theme";
import { initializeWorkspaceAudit } from "./workspace-audit";
import { initializeWorkspaceGitHub } from "./workspace-github";
import { initializeWorkspaceAttribution } from "./workspace-attribution";
import { initializeLinearSettings } from "./linear-settings";
import { initializeMcpConnections } from "./mcp-connections-settings";
import { initializeWorkspaceMembers } from "./workspace-members";
import { DASHBOARD_PATH } from "../../../dashboard-links";
import { clearSettingsLoads, settingsPageShown } from "./settings-loads";
import { renderSetupScreen, TWO_ROLE_REQUIREMENT } from "./setup-screen";
import { latestDoctorChecks } from "./doctor-checks";
import { mountSecretRotations } from "./secret-rotation";

type BrowserSession = {
  userId?: string;
  role: string;
  user?: { name: string; email: string } | null;
  workspaceId: string;
  csrfToken: string;
  workspaces: { id: string; name: string; role: string }[];
  setup?: { complete: boolean };
  /** How people sign in: with Linear, or with GitHub when Paws runs without Linear. */
  signIn?: "linear" | "github";
};

const SIGN_IN_RETURN = "paws.signInReturn";

let signedInReader = "";
let signedInWorkspace: string | null = null;

export function workspaceReader(): string {
  return signedInReader;
}

/** The name of the signed-in reader's workspace, or null without workspace sign-in. */
export function workspaceName(): string | null {
  return signedInWorkspace;
}

/** Sign-in always lands on the overview, so the page a signed-out reader opened is kept here. */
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
      clearRepositorySettings();
      signedInReader = "";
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
      root.textContent = "Paws could not be reached. Reload to try again.";
    }
    return false;
  }
  if (response.status === 404) {
    signedInReader = "local";
    setSettingsAdmin(true);
    if (root) {
      root.dataset.loaded = "true";
      renderMarkup(
        root,
        '<p data-settings-page="integrations">Configure workspace sign-in to manage service connections.</p><p data-settings-page="members">Configure workspace sign-in to manage members.</p>' +
          '<p data-settings-page="audit">Configure workspace sign-in to view workspace changes.</p>',
      );
    }
    return true;
  }
  if (response.status === 401) {
    const state = (await response.json().catch((caughtError4) => {
      journalCaught(caughtError4, "workspace.initializeWorkspaceAccess.json", null);
      return null;
    })) as {
      onboarding?: boolean;
      configured?: boolean;
      reconnect?: boolean;
      signIn?: "linear" | "github";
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
          `<section class="login-panel"><h1>${evidence ? "Sign in to view this evidence" : "Sign in to Paws"}</h1><p class="muted">Use the GitHub account a workspace admin invited.</p>${configured ? '<a class="btn primary" href="/auth/github">Sign in with GitHub</a>' : '<p role="status">The Paws server needs its GitHub App credentials. Ask the server operator to configure them, then reload this page.</p>'}</section>`,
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
        `<section class="login-panel"><h1>${heading}</h1><p class="muted">${lead}</p>${evidence || reconnect ? "" : `<p>${TWO_ROLE_REQUIREMENT}</p>`}${error ? `<p role="alert">${escapeHtml(error)}</p>` : ""}${configured ? '<a class="btn primary" href="/auth/linear">Sign in with Linear</a>' : '<p role="status">The Paws server needs its Linear app credentials. Ask the server operator to configure them, then reload this page.</p>'}</section>`,
      );
    if (root !== null) root.hidden = true;
    return false;
  }
  if (!response.ok) {
    if (root !== null) {
      root.hidden = false;
      renderMarkup(
        root,
        '<p role="status">Workspace access could not be checked. Reload to try again.</p><button class="btn" id="workspace-signout">Sign out</button>',
      );
      root.querySelector("#workspace-signout")?.addEventListener("click", () => {
        const csrf =
          document.querySelector('meta[name="paws-csrf"]')?.getAttribute("content") ?? "";
        void signOut(csrf).catch((caughtError5) => {
          journalCaught(caughtError5, "workspace.initializeWorkspaceAccess.signOut", null);
          root.querySelector("p")!.textContent = "Sign-out failed. Reload to try again.";
        });
      });
    }
    return false;
  }
  const session = (await response.json()) as BrowserSession;
  const linear = session.signIn !== "github";
  signedInReader = JSON.stringify([session.userId ?? null, session.workspaceId, session.role]);
  signedInWorkspace =
    session.workspaces.find((workspace) => workspace.id === session.workspaceId)?.name ?? null;
  setSettingsAdmin(session.role === "admin");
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
  const named = signedInWorkspace ?? "Workspace";
  const role = session.role.charAt(0).toUpperCase() + session.role.slice(1);
  renderMarkup(
    root,
    `<section data-settings-page="account" class="settings-section"><h2>${linear ? "Linear account" : "Your account"}</h2><div class="settings-account"><div class="flex min-w-0 flex-col gap-1"><strong>${escapeHtml(session.user?.name ?? (linear ? "Linear account" : "Your account"))}</strong>${session.user?.email ? `<span>${escapeHtml(session.user.email)}</span>` : ""}<span class="muted">${escapeHtml(role)} in ${escapeHtml(named)}</span></div><button class="btn" id="workspace-signout">Sign out</button><p id="workspace-feedback" class="empty:hidden" role="status"></p></div></section>${linear ? linearConnectionMarkup(named) : ""}`,
  );
  async function report(action: () => Promise<void>) {
    const feedback = root!.querySelector("#workspace-feedback");
    try {
      await action();
    } catch (error) {
      journalCaught(error, "workspace.report.action", null);
      if (feedback !== null)
        feedback.textContent =
          error instanceof Error ? error.message : "The change could not be saved.";
    }
  }
  root.querySelector("#workspace-signout")?.addEventListener(
    "click",
    () =>
      void report(async () => {
        await signOut(session.csrfToken);
      }),
  );
  initializeWorkspaceMembers(root, session);
  // Linear updates, the Linear connection and its secrets only apply while Linear is connected.
  if (linear) initializeLinearSettings(root, session.csrfToken, session.role === "admin");
  initializeWorkspaceAttribution(root, session.csrfToken);
  initializeMcpConnections(root, session.csrfToken);
  if (session.role === "admin") {
    if (linear) initializeLinearRotations(root, session.csrfToken);
    initializeWorkspaceGitHub(root, session.csrfToken, true, linear);
    initializeWorkspaceAudit(root);
  }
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

const LINEAR_ENVIRONMENT = [
  ["linear-client", ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET"]],
  ["linear-webhook", ["LINEAR_WEBHOOK_SECRET"]],
] as const;

function initializeLinearRotations(root: HTMLElement, csrfToken: string) {
  const account = root.querySelector('[data-settings-page="integrations"] .settings-account');
  const rotations = mountSecretRotations(account, csrfToken, [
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

export function linearConnectionMarkup(name: string): string {
  return `<section data-settings-page="integrations" class="settings-section"><div><h2>Linear</h2><p class="sub">Work, planning, and questions stay in Linear.</p></div><div class="settings-account"><div class="row"><span class="pill ok">Connected</span><span>${escapeHtml(name)}</span></div></div></section>`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function signOut(csrfToken: string) {
  const response = await fetch("/api/auth/logout", {
    method: "POST",
    headers: { "x-paws-csrf": csrfToken },
  });
  if (!response.ok) throw new Error("Sign-out failed. Reload to try again.");
  location.reload();
}

function setLoginLayout(login: boolean): void {
  for (const selector of ["#top", "#banner", "#linear-session-start", "#new-work"]) {
    const element = document.querySelector<HTMLElement>(selector);
    if (element) element.hidden = login;
  }
}
