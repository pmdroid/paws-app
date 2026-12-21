import { journalCaught } from "../journal";
import { loadWhenShown } from "./settings-loads";
import { renderMarkup } from "./theme";
import { ago, esc } from "./format";
import { githubUrl } from "./github-url";
import { githubDeliveryLine, type GitHubDelivery } from "./github-delivery";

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
) {
  // Without Linear the workspace has one team holding every member, so a repository is either
  // available to every member or not chosen.
  const intro = linear
    ? "Connect GitHub. Paws picks the repository from Linear's suggestion among those the app can access. Add repositories to a Linear team to limit that team to them."
    : "Connect GitHub and choose the repositories Paws can work on. Every member can start work on every repository you choose.";
  const section = document.createElement("section");
  section.id = "workspace-github-integration";
  section.className = "settings-section";
  section.dataset.settingsPage = "integrations";
  renderMarkup(
    section,
    `<div><h2>GitHub</h2><p class="sub">${esc(intro)}</p></div><div class="settings-account w-full"><div data-badge class="row empty:hidden"></div><p data-status role="status">Checking GitHub…</p><div class="row" data-actions></div><p data-feedback role="alert" class="empty:hidden"></p><div data-repository-editor class="w-full min-w-0"></div></div>`,
  );
  root.append(section);
  const status = section.querySelector<HTMLElement>("[data-status]")!;
  const badge = section.querySelector<HTMLElement>("[data-badge]")!;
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
    status.classList.toggle("text-muted-foreground", connected);
    if (connected) return renderMarkup(actions, "");
    renderMarkup(badge, "");
    if (installRequired && installationUrl && !requiresSignIn) {
      renderMarkup(
        actions,
        `<a class="btn primary" href="${esc(githubUrl(installationUrl, "install"))}" target="_blank" rel="noopener noreferrer" data-install>Install the GitHub App</a><button class="btn" type="button" data-refresh${pending ? " disabled" : ""}>Refresh repositories</button>`,
      );
      return;
    }
    renderMarkup(
      actions,
      `${requiresSignIn ? `<a class="btn primary" href="/auth/${linear ? "linear" : "github"}" data-signin>Sign in again</a>` : catalog?.signedIn ? '<button class="btn" type="button" data-login>Switch GitHub account</button>' : '<button class="btn primary" type="button" data-login>Sign in with GitHub</button>'}${catalog?.signedIn && installationUrl ? `<a class="btn" href="${esc(githubUrl(installationUrl, "install"))}" target="_blank" rel="noopener noreferrer" data-install>Choose repositories on GitHub</a>` : ""}<button class="btn" type="button" data-refresh>Refresh repositories</button>`,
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
      status.textContent = "Opening GitHub to reconnect…";
      paintActions();
      await authorize("/api/workspaces/github-connect", data.reconnect);
    } else {
      installationUrl = githubUrl(data.installationUrl!, "install");
      installRequired = true;
      status.textContent = "Give the GitHub App access to this workspace’s repositories.";
      paintActions();
    }
    return true;
  }
  function updateSelection() {
    const unavailable = unavailableMappings();
    renderMarkup(
      editor.querySelector<HTMLElement>("[data-unavailable]")!,
      unavailable.length
        ? `<p>Some saved access is unavailable to this GitHub account. Switch accounts or remove these entries before saving.</p><ul>${unavailable.map((entry) => `<li>${esc(entry.repository)} · ${esc(catalog?.teams?.find((team) => team.id === entry.teamId)?.name ?? entry.teamId)}</li>`).join("")}</ul><button class="btn" type="button" data-remove-unavailable${pending ? " disabled" : ""}>Remove unavailable repository access</button>`
        : "",
    );
    editor.querySelector<HTMLElement>("[data-selection]")!.textContent =
      new Set(selection.map((entry) => entry.repository)).size + " repositories selected";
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
    const lastPage = Math.max(0, Math.ceil(repositories.length / 25) - 1);
    page = Math.min(page, lastPage);
    renderMarkup(
      rows,
      `<table aria-label="GitHub repositories"><thead><tr><th scope="col">Repository</th><th scope="col">${linear ? "Linear teams" : "Available to"}</th></tr></thead><tbody>${repositories
        .slice(page * 25, page * 25 + 25)
        .map(
          (repo) =>
            `<tr><td>${esc(repo.repository)} <span class="muted">${repo.private ? "Private" : "Public"}</span></td><td><fieldset class="flex flex-wrap gap-3"><legend class="sr-only">${linear ? "Linear teams" : "Members"} for ${esc(repo.repository)}</legend>${(catalog!.teams ?? []).map((team) => `<label class="flex items-center gap-2"><input type="checkbox" name="mapping" data-repository="${esc(repo.repository)}" value="${esc(team.id)}" aria-label="Match ${esc(repo.repository)} to ${esc(team.name)}"${selection.some((entry) => entry.repository === repo.repository && entry.teamId === team.id) ? " checked" : ""} /><span>${linear ? `${esc(team.name)} (${esc(team.key)})` : "Every member"}</span></label>`).join("")}</fieldset></td></tr>`,
        )
        .join("")}</tbody></table>`,
    );
    editor.querySelector<HTMLElement>("[data-page]")!.textContent = repositories.length
      ? `${page * 25 + 1}–${Math.min((page + 1) * 25, repositories.length)} of ${repositories.length} repositories`
      : "No matching repositories.";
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
    renderMarkup(
      editor,
      `<form class="flex min-w-0 flex-col gap-4">${missing.length ? `<div role="alert"><p>The Paws GitHub App needs Read and write access to: ${missing.map((permission) => esc(permissionNames[permission] ?? permission)).join(", ")}.</p><p>Ask the Paws operator to update the App permissions, then approve the update on GitHub and refresh repositories.</p><a class="btn" href="https://github.com/settings/installations" target="_blank" rel="noopener noreferrer">Review GitHub App permissions</a></div>` : ""}${catalog.cached ? "" : `<p>Signed in as <strong>@${esc(catalog.login ?? "")}</strong></p>`}${(catalog.installations?.length ?? 0) ? `<label class="field"><span>GitHub account</span><select name="installationId">${catalog.installations!.map((installation) => `<option value="${esc(installation.id)}"${installation.id === catalog!.installationId ? " selected" : ""}>${esc(installation.account)}</option>`).join("")}</select></label>` : ""}${repositories.length && teams.length ? '<label class="field"><span>Find a repository</span><input type="search" name="repositorySearch" placeholder="Search repositories" /></label><p class="sub">' + (linear ? "Select the Linear teams that can use each repository." : "Select the repositories every member can work on.") + '</p><div data-repository-rows role="region" aria-label="Repository choices" tabindex="0" class="max-h-[28rem] overflow-auto"></div><div class="row"><button class="btn" type="button" data-previous>Previous</button><span data-page></span><button class="btn" type="button" data-next>Next</button></div>' : `<p>${!catalog.installations?.length ? "Give the Paws App access to your GitHub repositories, then refresh this list." : !repositories.length ? "Choose repositories the App can access on GitHub, then refresh this list." : "Ask your Linear administrator to give Paws access to a team, then refresh this list."}</p>`}<div data-unavailable role="status" class="flex flex-col gap-3 empty:hidden"></div><p data-selection role="status"></p><button class="btn primary" type="submit">Save repository access</button></form>`,
    );
    if (repositories.length && teams.length) paintRows();
    else updateSelection();
  }
  async function load(selected?: string) {
    if (pending) return;
    pending = true;
    setControls(true);
    feedback.textContent = "";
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
        );
      if (health.status === "setup_required") {
        catalog = null;
        renderMarkup(actions, "");
        renderMarkup(editor, "");
        status.textContent = "Ask your Paws operator to finish GitHub setup.";
        return;
      }
      installRequired = false;
      installationUrl = health.installationUrl;
      requiresSignIn = health.requiresSignIn === true;
      if (requiresSignIn) {
        connected = false;
        catalog = null;
        renderMarkup(editor, "");
        status.textContent = "Sign in again to manage GitHub repositories.";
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
          renderMarkup(
            badge,
            `<span class="pill ok">Connected</span><span>${esc(account ?? "")}</span>`,
          );
          status.textContent = `${updated}${githubDeliveryLine(health.lastDelivery)}`.trim();
        } else
          status.textContent = catalog.signedIn
            ? linear
              ? "Choose repositories and match them to Linear teams."
              : "Choose the repositories Paws can work on."
            : "Sign in with GitHub to choose your repositories.";
        paintEditor();
        if (catalog.signedIn) root.dispatchEvent(new Event("paws:github-signed-in"));
      }
      paintActions();
    } catch (error) {
      journalCaught(error, "github-repository-setup.load.fetch", null);
      connected = false;
      status.textContent = "GitHub connection unavailable.";
      feedback.textContent =
        error instanceof Error ? error.message : "GitHub could not be reached.";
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
          feedback.textContent =
            error instanceof Error ? error.message : "GitHub sign-in could not start.";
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
    feedback.textContent = "Saving repository access…";
    setControls(true);
    void request("/api/workspaces/github-setup", "PUT", { installationId, mappings, setupId })
      .then(async (data) => {
        if (await recoverInstallation(data)) {
          feedback.textContent = "";
          return;
        }
        pending = false;
        await load(installationId);
        feedback.textContent = "Repository access saved.";
        document.dispatchEvent(new Event("paws:github-access-changed"));
      })
      .catch((error: unknown) => {
        journalCaught(error, "github-repository-setup.initializeGitHubRepositorySetup.then", null);
        feedback.textContent =
          error instanceof Error ? error.message : "Repository access could not be saved.";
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
  loadWhenShown("integrations", () => void load());
}
