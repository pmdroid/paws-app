import { initializeGitHubAppSetup } from "./github-app-setup";
import { journalCaught } from "../journal";
import { routeHref } from "./route";
import { loadWhenShown } from "./settings-loads";
import { renderMarkup } from "./theme";
import { esc } from "./format";
import { initializeGitHubRepositorySetup } from "./github-repository-setup";
import { githubUrl } from "./github-url";
import { githubDeliveryLine, type GitHubDelivery } from "./github-delivery";
import { envVariable, type FieldSources } from "./env-source";
import { mountSecretRotations } from "./secret-rotation";

type GitHubStatus = {
  status:
    | "setup_required"
    | "needs_repositories"
    | "needs_installation"
    | "needs_access"
    | "needs_connection"
    | "connected";
  canManage: boolean;
  requiresSignIn: boolean;
  installationUrl?: string;
  repositoryCount?: number;
  lastDelivery?: GitHubDelivery;
};

export function initializeWorkspaceGitHub(
  root: HTMLElement,
  csrfToken: string,
  canEditRepositories = false,
  linear = true,
): void {
  loadWhenShown(
    "integrations",
    () =>
      void initializeGitHubAppSetup(root, csrfToken, (sources) =>
        initializeConfiguredWorkspaceGitHub(root, csrfToken, canEditRepositories, linear, sources),
      ),
  );
}

function initializeConfiguredWorkspaceGitHub(
  root: HTMLElement,
  csrfToken: string,
  canEditRepositories: boolean,
  linear: boolean,
  sources?: FieldSources,
) {
  if (canEditRepositories) {
    initializeGitHubRepositorySetup(root, csrfToken, linear);
    const variable = envVariable(sources, "webhookSecret");
    const account = root.matches("[data-setup-github]")
      ? null
      : root.querySelector("#workspace-github-integration .settings-account");
    mountSecretRotations(account, csrfToken, [
      {
        id: "github-webhook",
        label: "Webhook secret",
        path: "/api/workspaces/github-app/webhook-secret",
        fields: [],
        variables: variable ? [variable] : [],
        pendable: true,
        note: "Paws makes a new secret, sends it to GitHub and keeps the old one until GitHub accepts it.",
      },
    ]);
    return;
  }
  const section = document.createElement("section");
  section.id = "workspace-github-integration";
  section.dataset.settingsPage = "integrations";
  section.className = "settings-section";
  renderMarkup(
    section,
    `<div><h2>GitHub</h2><p class="sub">${linear ? "Open pull requests for work delegated in Linear." : "Open pull requests for work started in Paws."}</p></div><div class="settings-account"><div data-github-status role="status" aria-live="polite"><span>Checking connection…</span></div><p data-github-description></p><ul data-github-repositories class="empty:hidden" aria-label="Mapped repositories"></ul><p data-github-feedback role="alert"></p><div data-github-actions class="row"></div></div>`,
  );
  root.append(section);
  const status = section.querySelector<HTMLElement>("[data-github-status]")!;
  const description = section.querySelector<HTMLElement>("[data-github-description]")!;
  const feedback = section.querySelector<HTMLElement>("[data-github-feedback]")!;
  const actions = section.querySelector<HTMLElement>("[data-github-actions]")!;
  const mapped = section.querySelector<HTMLElement>("[data-github-repositories]")!;
  let data: GitHubStatus | null = null;
  let repositories: string[] = [];
  let pending = false;
  let waitingForInstall = false;

  function paint() {
    if (!data) return;
    const labels: Record<GitHubStatus["status"], string> = {
      setup_required: "Setup needed",
      needs_repositories: "No repositories",
      needs_installation: "Not installed",
      needs_access: "Access needed",
      needs_connection: "Ready to connect",
      connected: "Connected",
    };
    const connected = data.status === "connected";
    renderMarkup(
      status,
      `<div class="row"><span class="pill ${connected ? "ok" : "warn"}">${labels[data.status]}</span>${connected && repositories.length ? `<span>${esc(repositories[0]!.split("/")[0]!)}</span>` : ""}</div>`,
    );
    description.classList.toggle("text-muted-foreground", connected);
    renderMarkup(
      mapped,
      connected ? repositories.map((name) => `<li>${esc(name)}</li>`).join("") : "",
    );
    description.textContent =
      data.status === "connected"
        ? `Available for ${data.repositoryCount ?? 0} ${(data.repositoryCount ?? 0) === 1 ? "repository" : "repositories"}.${githubDeliveryLine(data.lastDelivery)}`
        : data.status === "setup_required"
          ? "Ask your Paws operator to finish GitHub setup."
          : data.status === "needs_repositories"
            ? canEditRepositories
              ? linear
                ? "Add the repositories Paws can work on for your Linear teams."
                : "Add the repositories Paws can work on."
              : "Ask a workspace admin to add repositories in Integrations."
            : !data.canManage
              ? "Ask a workspace admin to install and connect the GitHub App."
              : data.requiresSignIn
                ? "Sign in again to manage the GitHub connection."
                : data.status === "needs_connection"
                  ? "Approve GitHub access once. Paws handles the connection details."
                  : "Install the App on your workspace repositories, then return here to finish connecting.";
    let primary =
      data.status === "needs_repositories" && canEditRepositories
        ? `<a class="btn primary" href="${routeHref({ view: "workspace", page: "integrations" })}">Add repositories</a>`
        : "";
    if (
      data.canManage &&
      !["connected", "setup_required", "needs_repositories"].includes(data.status)
    ) {
      if (data.requiresSignIn)
        primary = '<a class="btn primary" href="/auth/linear" data-github-signin>Sign in again</a>';
      else if (data.status === "needs_connection")
        primary =
          '<button class="btn primary" type="button" data-github-connect>Connect GitHub</button>';
      else if (data.installationUrl)
        primary = `<a class="btn primary" href="${esc(githubUrl(data.installationUrl, "install"))}" target="_blank" rel="noopener noreferrer" data-github-install>${data.status === "needs_access" ? "Review GitHub access" : "Install GitHub App"}</a>`;
    }
    const manage =
      data.status === "connected" && data.canManage && data.installationUrl
        ? `<a href="${esc(githubUrl(data.installationUrl, "install"))}" target="_blank" rel="noopener noreferrer">Manage on GitHub</a>`
        : "";
    renderMarkup(
      actions,
      `${primary}${manage}${connected ? "" : '<button class="btn" type="button" data-github-refresh>Refresh status</button>'}`,
    );
  }

  async function load(): Promise<void> {
    if (pending) return;
    pending = true;
    feedback.textContent = "";
    for (const button of actions.querySelectorAll<HTMLButtonElement>("button"))
      button.disabled = true;
    try {
      const response = await fetch("/api/workspaces/github-connect", { cache: "no-store" });
      const body = (await response.json().catch((caughtError1) => {
        journalCaught(caughtError1, "workspace-github.load.json", null);
        return null;
      })) as (GitHubStatus & { error?: string }) | null;
      if (
        !response.ok ||
        !body ||
        ![
          "setup_required",
          "needs_repositories",
          "needs_installation",
          "needs_access",
          "needs_connection",
          "connected",
        ].includes(body.status)
      )
        throw new Error(body?.error ?? "GitHub could not be checked. Refresh status to try again.");
      data = body;
      if (body.status === "connected")
        repositories = await fetch("/api/workspaces/repositories", { cache: "no-store" })
          .then((answer) => answer.json() as Promise<{ repositories: { repository: string }[] }>)
          .then((answer) => [...new Set(answer.repositories.map((entry) => entry.repository))])
          .catch((caughtError) => {
            journalCaught(caughtError, "workspace-github.load.repositories", null);
            return repositories;
          });
      paint();
    } catch (error) {
      journalCaught(error, "workspace-github.load.fetch", null);
      renderMarkup(status, "<span>Connection unavailable</span>");
      feedback.textContent =
        error instanceof Error ? error.message : "GitHub could not be checked. Try again.";
      renderMarkup(
        actions,
        '<button class="btn" type="button" data-github-refresh>Refresh status</button>',
      );
    } finally {
      pending = false;
    }
  }

  async function connect(): Promise<void> {
    if (pending) return;
    pending = true;
    feedback.textContent = "";
    for (const button of actions.querySelectorAll<HTMLButtonElement>("button"))
      button.disabled = true;
    try {
      const response = await fetch("/api/workspaces/github-connect", {
        method: "POST",
        headers: { "content-type": "application/json", "x-paws-csrf": csrfToken },
        body: "{}",
      });
      const body = (await response.json().catch((caughtError2) => {
        journalCaught(caughtError2, "workspace-github.connect.json", null);
        return null;
      })) as {
        authorizationUrl?: string;
        installationUrl?: string;
        error?: string;
        code?: string;
      } | null;
      if (!response.ok || !body) {
        if (body?.code === "reauth_required" && data) {
          data.requiresSignIn = true;
          paint();
        }
        throw new Error(body?.error ?? "GitHub could not connect. Refresh status and try again.");
      }
      if (body.authorizationUrl)
        window.location.assign(githubUrl(body.authorizationUrl, "authorize"));
      else if (body.installationUrl && data) {
        data.status = "needs_installation";
        data.installationUrl = body.installationUrl;
        paint();
      } else throw new Error("GitHub could not connect. Refresh status and try again.");
    } catch (error) {
      journalCaught(error, "workspace-github.connect.fetch", null);
      feedback.textContent =
        error instanceof Error ? error.message : "GitHub could not connect. Try again.";
    } finally {
      pending = false;
      for (const button of actions.querySelectorAll<HTMLButtonElement>("button"))
        button.disabled = false;
    }
  }

  section.addEventListener("click", (event) => {
    const target = (event.target as Element).closest<HTMLElement>(
      "[data-github-refresh], [data-github-connect], [data-github-signin], [data-github-install]",
    );
    if (!target) return;
    if (target.hasAttribute("data-github-signin")) {
      try {
        sessionStorage.setItem("paws.settingsReturn", "/workspace/integrations");
      } catch (caughtError3) {
        journalCaught(caughtError3, "workspace-github.initializeWorkspaceGitHub.setItem", null);
      }
    }
    if (target.hasAttribute("data-github-install")) waitingForInstall = true;
    if (target.hasAttribute("data-github-refresh")) void load();
    if (target.hasAttribute("data-github-connect")) void connect();
  });
  document.addEventListener("paws:github-access-changed", () => {
    if (section.isConnected) void load();
  });
  loadWhenShown("integrations", () => {
    window.addEventListener("focus", () => {
      if (!section.isConnected || section.hidden || root.hidden) return;
      void load().then(() => {
        if (
          waitingForInstall &&
          data?.status === "needs_connection" &&
          data.canManage &&
          !data.requiresSignIn
        ) {
          waitingForInstall = false;
          void connect();
        }
      });
    });
    void load();
  });
}
