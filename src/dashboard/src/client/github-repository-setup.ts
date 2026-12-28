import { journalCaught } from "../journal";
import { loadWhenShown } from "./settings-loads";
import { renderMarkup } from "./theme";
import { ago, esc } from "./format";
import { DASHBOARD_PATH } from "../../../dashboard-links";
import { githubUrl } from "./github-url";
import { githubDeliveryLine, type GitHubDelivery } from "./github-delivery";
import { plainMarkup, settingsCheckbox } from "./settings-forms";
import { settingsStatus, settingsTable } from "./settings-markup";
import { settingsRow, settingsSection } from "./ui/design-markup";

const PAGE_SIZE = 25;

type Mapping = { repository: string; teamId: string };
type SetupResponse = {
  authorizationUrl?: string;
  reconnect?: { installationId: string };
  installationUrl?: string;
};
type Catalog = {
  signedIn: boolean;
  setupId?: string;
  login?: string;
  installations?: { id: string; account: string }[];
  installationId?: string | null;
  repositories?: { repository: string; private: boolean }[];
  teams?: { id: string; name: string; key: string }[];
  missingPermissions?: string[];
  mappings: Mapping[];
  cached?: boolean;
  refreshedAt?: number;
};

export function initializeGitHubRepositorySetup(
  root: HTMLElement,
  csrfToken: string,
  linear = true,
  localOwner = false,
) {
  // Why: Without Linear the workspace has one team holding every member, so a repository is either available to every member or not chosen.
  const connectionHint = linear
    ? "Paws picks the repository from Linear's suggestion among those the app can access."
    : "Paws opens pull requests with its GitHub App.";
  const accessHint = linear
    ? "Select the Linear teams that can use each repository. A team with repositories is limited to them."
    : `Select the repositories Paws can work on.${localOwner ? "" : " Every member can start work on every repository you choose."}`;
  // Why: A local Paws has no sign-in page. Opening its dashboard again gives the owner a session.
  const [signInPath, signInLabel] = localOwner
    ? [`${DASHBOARD_PATH}/settings/integrations`, "Open this page again"]
    : [linear ? "/auth/linear" : "/auth/github", "Sign in again"];
  const section = document.createElement("section");
  section.id = "workspace-github-integration";
  section.dataset.settingsPage = "integrations";
  renderMarkup(
    section,
    `<div>${settingsSection("GitHub")}${settingsRow(
      { label: "Connection", hint: connectionHint },
      '<div data-status role="status"></div><div class="settings-buttons" data-actions hidden></div><div data-feedback role="alert" hidden></div>',
    )}<div data-github-secrets></div><div data-repository-editor></div></div>`,
  );
  root.append(section);
  const status = section.querySelector<HTMLElement>("[data-status]")!;
  const actions = section.querySelector<HTMLElement>("[data-actions]")!;
  const feedback = section.querySelector<HTMLElement>("[data-feedback]")!;
  const editor = section.querySelector<HTMLElement>("[data-repository-editor]")!;
  let catalog: Catalog | null = null;
  let requiresSignIn = false;
  let pending = false;
  let installationUrl: string | undefined;
  let connected = false;
  let installRequired = false;
  let waitingForInstall = false;
  let selection: Mapping[] = [];
  let page = 0;
  let search = "";

  const fill = (element: HTMLElement, html: string) => {
    renderMarkup(element, html);
    element.hidden = html === "";
  };
  const showStatus = (
    state: Parameters<typeof settingsStatus>[0] | null,
    label: string,
    detail = "",
  ) =>
    fill(
      status,
      `<div class="settings-stack">${state ? settingsStatus(state, label) : `<p class="ds-hint">${esc(label)}</p>`}${detail ? `<p class="ds-hint">${esc(detail)}</p>` : ""}</div>`,
    );
  const showFeedback = (text: string) => fill(feedback, text ? settingsStatus("bad", text) : "");
  function showSaveResult(state: "ok" | "bad" | null, text: string) {
    const result = editor.querySelector<HTMLElement>("[data-save-result]");
    if (!result) return state === "ok" ? undefined : showFeedback(text);
    fill(
      result,
      !text ? "" : state ? settingsStatus(state, text) : `<p class="ds-hint">${esc(text)}</p>`,
    );
  }

  function setControls(disabled: boolean) {
    for (const control of section.querySelectorAll<
      HTMLInputElement | HTMLButtonElement | HTMLSelectElement
    >("input,button,select"))
      control.disabled = disabled;
    if (!disabled && catalog?.signedIn && editor.querySelector("form")) {
      if (editor.querySelector("[data-repository-rows]")) paintRows();
      else updateSelection();
    }
  }
  function paintActions() {
    if (connected) return fill(actions, "");
    if (installRequired && installationUrl && !requiresSignIn) {
      fill(
        actions,
        `<a class="btn primary" href="${esc(githubUrl(installationUrl, "install"))}" target="_blank" rel="noopener noreferrer" data-install>Install the GitHub App</a><button class="btn" type="button" data-refresh${pending ? " disabled" : ""}>Refresh repositories</button>`,
      );
      return;
    }
    fill(
      actions,
      `${requiresSignIn ? `<a class="btn primary" href="${signInPath}" data-signin>${signInLabel}</a>` : catalog?.signedIn ? '<button class="btn" type="button" data-login>Switch GitHub account</button>' : '<button class="btn primary" type="button" data-login>Sign in with GitHub</button>'}${catalog?.signedIn && installationUrl ? `<a class="btn" href="${esc(githubUrl(installationUrl, "install"))}" target="_blank" rel="noopener noreferrer" data-install>Choose repositories on GitHub</a>` : ""}<button class="btn" type="button" data-refresh>Refresh repositories</button>`,
    );
    for (const button of actions.querySelectorAll<HTMLButtonElement>("button"))
      button.disabled = pending;
  }
  async function request(path: string, method = "GET", body?: unknown) {
    const response = await fetch(path, {
      method,
      cache: "no-store",
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json", "x-paws-csrf": csrfToken },
            body: JSON.stringify(body),
          }),
    });
    const data = (await response.json().catch((caughtError1) => {
      journalCaught(caughtError1, "github-repository-setup.request.json", null);
      return null;
    })) as
      | ({
          error?: string;
          code?: string;
        } & SetupResponse)
      | null;
    if (!response.ok || !data) {
      if (
        data?.code === "reauth_required" ||
        data?.code === "admin_required" ||
        response.status === 401
      ) {
        requiresSignIn = true;
        connected = false;
        catalog = null;
        renderMarkup(editor, "");
        paintActions();
      }
      throw new Error(
        data?.error ?? "GitHub could not be reached. Refresh repositories to try again.",
        { cause: data?.error ? "server" : undefined },
      );
    }
    return data;
  }
  async function authorize(path: string, body: object) {
    const { authorizationUrl } = await request(path, "POST", body);
    window.location.assign(githubUrl(authorizationUrl ?? "", "authorize"));
  }
  async function recoverInstallation(data: SetupResponse) {
    if (!data.reconnect && !data.installationUrl) return false;
    connected = false;
    catalog = null;
    renderMarkup(editor, "");
    if (data.reconnect) {
      installRequired = false;
      showStatus(null, "Opening GitHub to reconnect…");
      paintActions();
      await authorize("/api/workspaces/github-connect", data.reconnect);
    } else {
      installationUrl = githubUrl(data.installationUrl!, "install");
      installRequired = true;
      showStatus(
        "attention",
        "Not installed",
        "Give the GitHub App access to this workspace’s repositories.",
      );
      paintActions();
    }
    return true;
  }
  function updateSelection() {
    const unavailable = unavailableMappings();
    fill(
      editor.querySelector<HTMLElement>("[data-unavailable]")!,
      unavailable.length
        ? `<div class="settings-stack">${settingsStatus("bad", "Some saved access is unavailable to this GitHub account")}<p class="ds-hint">Switch accounts or remove these entries before saving.</p>${unavailable.map((entry) => `<span>${esc(entry.repository)} · ${esc(catalog?.teams?.find((team) => team.id === entry.teamId)?.name ?? entry.teamId)}</span>`).join("")}<div class="settings-buttons"><button class="btn" type="button" data-remove-unavailable${pending ? " disabled" : ""}>Remove unavailable repository access</button></div></div>`
        : "",
    );
    const count = new Set(selection.map((entry) => entry.repository)).size;
    editor.querySelector<HTMLElement>("[data-selection]")!.textContent =
      `${count} ${count === 1 ? "repository" : "repositories"} selected`;
    const button = editor.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const removing = selection.length === 0 && (catalog?.mappings.length ?? 0) > 0;
    button.textContent = removing ? "Remove all repository access" : "Save repository access";
    button.disabled =
      pending ||
      unavailable.length > 0 ||
      (catalog?.missingPermissions?.length ?? 0) > 0 ||
      (selection.length === 0 && !removing);
  }
  function unavailableMappings() {
    return selection.filter(
      (entry) =>
        !catalog?.repositories?.some((repo) => repo.repository === entry.repository) ||
        !catalog.teams?.some((team) => team.id === entry.teamId),
    );
  }
  function paintRows() {
    if (!catalog?.signedIn) return;
    const rows = editor.querySelector<HTMLElement>("[data-repository-rows]")!;
    const repositories = (catalog.repositories ?? []).filter((entry) =>
      entry.repository.includes(search.toLowerCase()),
    );
    const lastPage = Math.max(0, Math.ceil(repositories.length / PAGE_SIZE) - 1);
    page = Math.min(page, lastPage);
    const teams = (repository: string) =>
      (catalog!.teams ?? [])
        .map((team) =>
          settingsCheckbox(
            `name="mapping" data-repository="${esc(repository)}" value="${esc(team.id)}" aria-label="Match ${esc(repository)} to ${esc(team.name)}"`,
            linear ? `${team.name} (${team.key})` : "Every member",
            selection.some((entry) => entry.repository === repository && entry.teamId === team.id),
          ),
        )
        .join("");
    renderMarkup(
      rows,
      settingsTable({
        label: "Repository choices",
        columns: [
          { label: "Repository" },
          { label: "Visibility" },
          { label: linear ? "Linear teams" : "Available to" },
        ],
        rows: repositories.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((repo) => ({
          cells: [
            esc(repo.repository),
            repo.private ? "Private" : "Public",
            `<div class="settings-buttons" role="group" aria-label="${linear ? "Linear teams" : "Members"} for ${esc(repo.repository)}">${teams(repo.repository)}</div>`,
          ],
        })),
        empty: "No matching repositories.",
      }),
    );
    editor.querySelector<HTMLElement>("[data-page]")!.textContent =
      `${page * PAGE_SIZE + 1}–${Math.min((page + 1) * PAGE_SIZE, repositories.length)} of ${repositories.length} repositories`;
    editor.querySelector<HTMLElement>("[data-paging]")!.hidden = lastPage === 0;
    editor.querySelector<HTMLButtonElement>("[data-previous]")!.disabled = page === 0;
    editor.querySelector<HTMLButtonElement>("[data-next]")!.disabled = page === lastPage;
    updateSelection();
  }
  function paintEditor() {
    if (!catalog?.signedIn || requiresSignIn) {
      renderMarkup(editor, "");
      return;
    }
    const repositories = catalog.repositories ?? [];
    const teams = catalog.teams ?? [];
    const permissionNames: Record<string, string> = {
      contents: "Contents",
      pull_requests: "Pull requests",
      checks: "Checks",
      issues: "Issues",
    };
    const missing = catalog.missingPermissions ?? [];
    const permissions = missing.length
      ? settingsRow(
          {
            label: "App permissions",
            hint: "Ask the Paws operator to update the App permissions, then approve the update on GitHub and refresh repositories.",
          },
          `<div role="alert">${settingsStatus("bad", `The Paws GitHub App needs Read and write access to: ${missing.map((permission) => permissionNames[permission] ?? permission).join(", ")}`)}</div><div class="settings-buttons"><a class="btn" href="https://github.com/settings/installations" target="_blank" rel="noopener noreferrer">Review GitHub App permissions</a></div>`,
        )
      : "";
    const account = catalog.installations?.length
      ? settingsRow(
          { label: "GitHub account", controlId: "github-installation" },
          `<select id="github-installation" name="installationId">${catalog.installations.map((installation) => `<option value="${esc(installation.id)}"${installation.id === catalog!.installationId ? " selected" : ""}>${esc(installation.account)}</option>`).join("")}</select>`,
        )
      : "";
    const choices =
      repositories.length && teams.length
        ? `<input class="settings-narrow" type="search" name="repositorySearch" aria-label="Find a repository" placeholder="Search repositories"><div data-repository-rows class="settings-fill"></div><div class="settings-buttons" data-paging hidden><button class="btn" type="button" data-previous>Previous</button><span class="settings-unit" data-page></span><button class="btn" type="button" data-next>Next</button></div>`
        : `<span>${!catalog.installations?.length ? "Give the Paws App access to your GitHub repositories, then refresh this list." : !repositories.length ? "Choose repositories the App can access on GitHub, then refresh this list." : "Ask your Linear administrator to give Paws access to a team, then refresh this list."}</span>`;
    renderMarkup(
      editor,
      plainMarkup(
        `<form>${permissions}${account}${settingsRow(
          {
            label: "Repositories",
            hint: accessHint + " A workspace helper key enables automatic repository summaries.",
          },
          `${choices}<div data-unavailable role="status" hidden></div><div class="settings-buttons"><button class="btn primary" type="submit">Save repository access</button><span class="settings-unit" data-selection role="status"></span></div><div data-save-result role="status" hidden></div>`,
        )}</form>`,
      ),
    );
    if (repositories.length && teams.length) paintRows();
    else updateSelection();
  }
  async function load(selected?: string) {
    if (pending) return;
    pending = true;
    setControls(true);
    showFeedback("");
    paintActions();
    try {
      const healthResponse = await fetch("/api/workspaces/github-connect", { cache: "no-store" });
      const health = (await healthResponse.json().catch((caughtError2) => {
        journalCaught(caughtError2, "github-repository-setup.load.json", null);
        return null;
      })) as {
        status?: string;
        requiresSignIn?: boolean;
        installationUrl?: string;
        repositoryCount?: number;
        lastDelivery?: GitHubDelivery;
        error?: string;
      } | null;
      if (!healthResponse.ok || !health)
        throw new Error(
          health?.error ?? "GitHub could not be checked. Refresh repositories to try again.",
          { cause: health?.error ? "server" : undefined },
        );
      if (health.status === "setup_required") {
        catalog = null;
        fill(actions, "");
        renderMarkup(editor, "");
        showStatus("attention", "Setup needed", "Ask your Paws operator to finish GitHub setup.");
        return;
      }
      installRequired = false;
      installationUrl = health.installationUrl;
      requiresSignIn = health.requiresSignIn === true;
      if (requiresSignIn) {
        connected = false;
        catalog = null;
        renderMarkup(editor, "");
        showStatus("attention", "Sign in again to manage GitHub repositories");
      } else {
        let data = await request(
          `/api/workspaces/github-setup${selected ? `?installationId=${encodeURIComponent(selected)}` : ""}`,
        );
        if (await recoverInstallation(data)) return;
        catalog = data as unknown as Catalog;
        if (!selected && catalog.mappings.length) {
          const account = catalog.installations?.find(
            (installation) =>
              installation.account.toLowerCase() ===
              catalog!.mappings[0]!.repository.split("/")[0]!.toLowerCase(),
          );
          if (account && account.id !== catalog.installationId) {
            data = await request(
              "/api/workspaces/github-setup?installationId=" + encodeURIComponent(account.id),
            );
            if (await recoverInstallation(data)) return;
            catalog = data as unknown as Catalog;
          }
        }
        selection = structuredClone(catalog.mappings);
        page = 0;
        search = "";
        connected = health.status === "connected" && catalog.cached === true;
        if (connected) {
          const account = (catalog.mappings[0] ?? catalog.repositories?.[0])?.repository.split(
            "/",
          )[0];
          const updated = catalog.refreshedAt
            ? `Updated ${ago(new Date(catalog.refreshedAt).toISOString(), new Date().toISOString())}.`
            : "";
          showStatus(
            "ok",
            account ? `Connected · ${account}` : "Connected",
            `${updated}${githubDeliveryLine(health.lastDelivery)}`.trim(),
          );
        } else if (catalog.signedIn)
          showStatus(
            "attention",
            linear
              ? "Choose repositories and match them to Linear teams"
              : "Choose the repositories Paws can work on",
            catalog.cached ? "" : `Signed in as @${catalog.login ?? ""}.`,
          );
        else showStatus("off", "Not connected", "Sign in with GitHub to choose your repositories.");
        paintEditor();
        if (catalog.signedIn) root.dispatchEvent(new Event("paws:github-signed-in"));
      }
      paintActions();
    } catch (error) {
      journalCaught(error, "github-repository-setup.load.fetch", null);
      connected = false;
      showStatus(
        "bad",
        "GitHub connection unavailable",
        error instanceof Error && error.cause === "server" ? error.message : "",
      );
      paintActions();
    } finally {
      pending = false;
      setControls(false);
    }
  }
  section.addEventListener("click", (event) => {
    const target = (event.target as Element).closest<HTMLElement>(
      "[data-login],[data-signin],[data-refresh],[data-install],[data-next],[data-previous]",
    );
    if (!target) return;
    if (target.hasAttribute("data-signin")) {
      try {
        sessionStorage.setItem("paws.settingsReturn", "/workspace/integrations");
      } catch (caughtError3) {
        journalCaught(
          caughtError3,
          "github-repository-setup.initializeGitHubRepositorySetup.setItem",
          null,
        );
      }
    }
    if (target.hasAttribute("data-install")) waitingForInstall = true;
    if (target.hasAttribute("data-refresh")) void load(catalog?.installationId ?? undefined);
    if (target.hasAttribute("data-next")) {
      page++;
      paintRows();
    }
    if (target.hasAttribute("data-previous")) {
      page--;
      paintRows();
    }
    if (target.hasAttribute("data-login") && !pending) {
      pending = true;
      setControls(true);
      paintActions();
      void authorize("/api/workspaces/github-setup", {})
        .catch((error: unknown) => {
          journalCaught(
            error,
            "github-repository-setup.initializeGitHubRepositorySetup.then",
            null,
          );
          showFeedback(error instanceof Error ? error.message : "GitHub sign-in could not start.");
        })
        .finally(() => {
          pending = false;
          paintActions();
          setControls(false);
        });
    }
  });
  editor.addEventListener("click", (event) => {
    if (pending || !(event.target as Element).closest("[data-remove-unavailable]")) return;
    const unavailable = unavailableMappings();
    selection = selection.filter((entry) => !unavailable.includes(entry));
    updateSelection();
  });
  editor.addEventListener("input", (event) => {
    const target = event.target as HTMLInputElement;
    if (target.name === "repositorySearch") {
      search = target.value;
      page = 0;
      paintRows();
    }
  });
  editor.addEventListener("change", (event) => {
    const target = event.target as HTMLInputElement;
    if (target.name === "installationId") void load(target.value);
    if (target.name === "mapping") {
      selection = selection.filter(
        (entry) => entry.repository !== target.dataset.repository || entry.teamId !== target.value,
      );
      if (target.checked)
        selection.push({ repository: target.dataset.repository!, teamId: target.value });
      updateSelection();
    }
  });
  editor.addEventListener("submit", (event) => {
    event.preventDefault();
    if (
      pending ||
      !catalog?.installationId ||
      unavailableMappings().length ||
      catalog.missingPermissions?.length
    )
      return;
    const installationId = catalog.installationId;
    const setupId = catalog.setupId;
    const mappings = structuredClone(selection);
    pending = true;
    showSaveResult(null, "Saving repository access…");
    setControls(true);
    void request("/api/workspaces/github-setup", "PUT", { installationId, mappings, setupId })
      .then(async (data) => {
        if (await recoverInstallation(data)) {
          return;
        }
        pending = false;
        await load(installationId);
        showSaveResult("ok", "Repository access saved.");
        document.dispatchEvent(new Event("paws:github-access-changed"));
      })
      .catch((error: unknown) => {
        journalCaught(error, "github-repository-setup.initializeGitHubRepositorySetup.then", null);
        showSaveResult(
          "bad",
          error instanceof Error ? error.message : "Repository access could not be saved.",
        );
      })
      .finally(() => {
        pending = false;
        setControls(false);
      });
  });
  window.addEventListener("focus", () => {
    if (waitingForInstall && section.isConnected && !section.hidden && !root.hidden) {
      waitingForInstall = false;
      void load();
    }
  });
  showStatus(null, "Checking GitHub…");
  loadWhenShown("integrations", () => void load());
}
