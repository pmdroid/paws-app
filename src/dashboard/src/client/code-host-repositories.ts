import { ArrowRight } from "lucide-react";
import { actionStyle, icon } from "./work-pages";
import { journalCaught } from "../journal";
import { renderMarkup } from "./theme";
import { ago, esc } from "./format";
import { dashboardPath } from "../../../dashboard-links";
import type { CodeHostSetupGuide } from "../../../plugins";
import { routePath } from "./route";
import { githubDeliveryLine, type GitHubDelivery } from "./github-delivery";
import { plainMarkup, settingsCheckbox } from "./settings-forms";
import { settingsStatus, settingsTable } from "./settings-markup";
import { settingsRow, settingsSection } from "./ui/design-markup";

const PAGE_SIZE = 25;
const SETUP = "/api/workspaces/repository-setup";
const CONNECTION = "/api/workspaces/github-connect";

type WithoutAccess = { repository: string; missingPermissions: string[] };
type Mapping = { repository: string; teamId: string };
type SetupResponse = {
  authorizationUrl?: string;
  reconnect?: { installationId: string };
  installationUrl?: string;
};
type Catalog = {
  signedIn: boolean;
  setupId?: string;
  generation?: number;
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

export type SetupHost = Pick<
  CodeHostSetupGuide,
  "id" | "label" | "app" | "hosts" | "permissionsUrl"
> &
  Partial<Pick<CodeHostSetupGuide, "steps">>;

/* Security: The browser only goes to the code host's own sites. */
function hostUrl({ hosts, label }: SetupHost, value = ""): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (url?.protocol !== "https:" || url.username || url.password || !hosts.includes(url.host))
    throw new Error(`${label} returned an invalid connection link. Refresh to try again.`);
  return url.href;
}

/* Invariant: The part of a code host's page where an admin chooses its repositories. The first setup shows the same part. */
export function initializeCodeHostRepositories(
  root: HTMLElement,
  csrfToken: string,
  host: SetupHost,
  localOwner = false,
) {
  const { label, app } = host;
  const setup = root.hasAttribute("data-setup-github");
  const ownPage = routePath({ view: "workspace", page: "plugins", plugin: host.id });
  const connectionHint = `Paws opens pull requests with its ${app}.`;
  const scope =
    host.steps?.repositories.hint ?? "Every member can start work on every repository you choose.";
  const accessHint = localOwner
    ? "Select the repositories Paws can work on."
    : `Select the repositories Paws can work on. ${scope}`;
  // Why: A local Paws has no sign-in page. Opening its dashboard again gives the owner a session.
  const [signInPath, signInLabel] = localOwner
    ? [dashboardPath(ownPage), "Open this page again"]
    : ["/auth/github", "Sign in again"];
  const section = document.createElement("section");
  section.id = "code-host-repositories";
  const connection = settingsRow(
    { label: "Connection", hint: connectionHint },
    '<div data-status role="status"></div><div class="settings-buttons" data-actions hidden></div><div data-feedback role="alert" hidden></div>',
  );
  const targets = '<div data-access role="alert" hidden></div><div data-repository-editor></div>';
  renderMarkup(
    section,
    setup
      ? `<div>${targets}<details class="ob-detail" data-setup-connection open><summary>Connection settings</summary><div data-host-credentials></div>${connection}</details></div>`
      : `<div>${settingsSection("Repositories")}${connection}${targets}</div>`,
  );
  root.append(section);
  const status = section.querySelector<HTMLElement>("[data-status]")!;
  const actions = section.querySelector<HTMLElement>("[data-actions]")!;
  const feedback = section.querySelector<HTMLElement>("[data-feedback]")!;
  const access = section.querySelector<HTMLElement>("[data-access]")!;
  const editor = section.querySelector<HTMLElement>("[data-repository-editor]")!;
  const connectionPanel = section.querySelector<HTMLDetailsElement>("[data-setup-connection]");
  function showConnection() {
    if (!connectionPanel) return;
    connectionPanel.open = true;
    root.dispatchEvent(new Event("paws:code-host-disconnected"));
  }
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
    text: string,
    detail = "",
  ) =>
    fill(
      status,
      `<div class="settings-stack">${state ? settingsStatus(state, text) : `<p class="ds-hint">${esc(text)}</p>`}${detail ? `<p class="ds-hint">${esc(detail)}</p>` : ""}</div>`,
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
      if (!control.closest("[data-host-credentials]")) control.disabled = disabled;
    if (!disabled && catalog?.signedIn && editor.querySelector("form")) {
      if (editor.querySelector("[data-repository-rows]")) paintRows();
      else updateSelection();
    }
  }
  const link = (url: string, text: string, attributes = "") =>
    `<a class="btn" href="${esc(url)}" target="_blank" rel="noopener noreferrer"${attributes}>${esc(text)}</a>`;
  const permissionsLink = () =>
    host.permissionsUrl ? link(host.permissionsUrl, `Change permissions on ${label}`) : "";
  function paintActions() {
    if (connected) return fill(actions, permissionsLink());
    if (installRequired && installationUrl && !requiresSignIn) {
      fill(
        actions,
        `<a class="btn primary" href="${esc(installationUrl)}" target="_blank" rel="noopener noreferrer" data-install>Install the ${esc(app)}</a><button class="btn" type="button" data-refresh${pending ? " disabled" : ""}>Refresh repositories</button>`,
      );
      return;
    }
    fill(
      actions,
      `${requiresSignIn ? `<a class="btn primary" href="${signInPath}" data-signin>${signInLabel}</a>` : catalog?.signedIn ? `<button class="btn" type="button" data-login>Switch ${esc(label)} account</button>` : `<button class="btn primary" type="button" data-login>Sign in with ${esc(label)}</button>`}${catalog?.signedIn && installationUrl ? link(installationUrl, `Choose repositories on ${label}`, " data-install") : ""}<button class="btn" type="button" data-refresh>Refresh repositories</button>`,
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
      journalCaught(caughtError1, "code-host-repositories.request.json", null);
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
        showConnection();
        paintActions();
      }
      throw new Error(
        data?.error ?? `${label} could not be reached. Refresh repositories to try again.`,
        { cause: data?.error ? "server" : undefined },
      );
    }
    return data;
  }
  async function authorize(path: string, body: object) {
    const { authorizationUrl } = await request(path, "POST", body);
    window.location.assign(hostUrl(host, authorizationUrl));
  }
  async function recoverInstallation(data: SetupResponse) {
    if (!data.reconnect && !data.installationUrl) return false;
    connected = false;
    catalog = null;
    renderMarkup(editor, "");
    showConnection();
    if (data.reconnect) {
      installRequired = false;
      showStatus(null, `Opening ${label} to reconnect…`);
      paintActions();
      await authorize(CONNECTION, data.reconnect);
    } else {
      installationUrl = hostUrl(host, data.installationUrl);
      installRequired = true;
      showStatus(
        "attention",
        "Not installed",
        `Give the ${app} access to this workspace’s repositories.`,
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
        ? `<div class="settings-stack">${settingsStatus("bad", `Some saved access is unavailable to this ${label} account`)}<p class="ds-hint">Switch accounts or remove these entries before saving.</p>${unavailable.map((entry) => `<span>${esc(entry.repository)} · ${esc(catalog?.teams?.find((team) => team.id === entry.teamId)?.name ?? entry.teamId)}</span>`).join("")}<div class="settings-buttons"><button class="btn" type="button" data-remove-unavailable${pending ? " disabled" : ""}>Remove unavailable repository access</button></div></div>`
        : "",
    );
    const count = new Set(selection.map((entry) => entry.repository)).size;
    editor.querySelector<HTMLElement>("[data-selection]")!.textContent =
      `${count} ${count === 1 ? "repository" : "repositories"} selected`;
    const button = editor.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const removing = selection.length === 0 && (catalog?.mappings.length ?? 0) > 0;
    const saveLabel = button.querySelector("[data-save-label]") ?? button;
    saveLabel.textContent = removing ? "Remove all repository access" : "Save repository access";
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
    const groups = catalog.teams ?? [];
    const teams = (repository: string) =>
      groups
        .map((team) =>
          settingsCheckbox(
            `name="mapping" data-repository="${esc(repository)}" value="${esc(team.id)}" aria-label="Match ${esc(repository)} to ${esc(team.name)}"`,
            setup ? (groups.length === 1 ? "All members" : team.name) : "Every member",
            selection.some((entry) => entry.repository === repository && entry.teamId === team.id),
          ),
        )
        .join("");
    const visible = repositories.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    renderMarkup(
      rows,
      setup
        ? visible
            .map((repo) =>
              settingsRow(
                { label: repo.repository, hint: repo.private ? "Private" : "Public" },
                teams(repo.repository),
              ),
            )
            .join("") || '<p class="ds-hint">No matching repositories.</p>'
        : settingsTable({
            label: "Repository choices",
            columns: [{ label: "Repository" }, { label: "Visibility" }, { label: "Available to" }],
            rows: visible.map((repo) => ({
              cells: [
                esc(repo.repository),
                repo.private ? "Private" : "Public",
                `<div class="settings-buttons" role="group" aria-label="Members for ${esc(repo.repository)}">${teams(repo.repository)}</div>`,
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
    const missing = catalog.missingPermissions ?? [];
    const permissions = missing.length
      ? settingsRow(
          {
            label: "App permissions",
            hint: `Ask the Paws operator to update the App permissions, then approve the update on ${label} and refresh repositories.`,
          },
          `<div role="alert">${settingsStatus("bad", `The ${app} needs Read and write access to: ${missing.join(", ")}`)}</div><div class="settings-buttons">${permissionsLink()}</div>`,
        )
      : "";
    const account = catalog.installations?.length
      ? settingsRow(
          { label: `${label} account`, controlId: "code-host-installation" },
          `<select id="code-host-installation" name="installationId">${catalog.installations.map((installation) => `<option value="${esc(installation.id)}"${installation.id === catalog!.installationId ? " selected" : ""}>${esc(installation.account)}</option>`).join("")}</select>`,
        )
      : "";
    const searchInput =
      '<input class="settings-narrow" type="search" name="repositorySearch" aria-label="Find a repository" placeholder="Search repositories">';
    const choices =
      repositories.length && teams.length
        ? `${setup ? settingsRow({ label: "Repositories", help: accessHint }, searchInput) : searchInput}<div data-repository-rows class="settings-fill"></div><div class="settings-buttons" data-paging hidden><button class="btn" type="button" data-previous>Previous</button><span class="settings-unit" data-page></span><button class="btn" type="button" data-next>Next</button></div>`
        : `<span>${!catalog.installations?.length ? `Give the ${esc(app)} access to your repositories, then refresh this list.` : !repositories.length ? `Choose repositories the App can access on ${esc(label)}, then refresh this list.` : "Workspace access is unavailable. Refresh this list to try again."}</span>`;
    const save = setup
      ? `<button ${actionStyle()} type="submit"><span data-save-label>Save repository access</span>${icon(ArrowRight)}</button>`
      : '<button class="btn primary" type="submit">Save repository access</button>';
    const controls = `${choices}<div data-unavailable role="status" hidden></div><div class="${setup ? "ob-footer" : "settings-buttons"}">${save}<span class="settings-unit" data-selection role="status"></span></div><div data-save-result role="status" hidden></div>`;
    renderMarkup(
      editor,
      plainMarkup(
        `<form>${setup ? settingsSection("Repository access") : ""}${permissions}${account}${setup ? controls : settingsRow({ label: "Repositories", hint: accessHint }, controls)}</form>`,
      ),
    );
    if (repositories.length && teams.length) paintRows();
    else updateSelection();
  }
  function paintAccess(entries: readonly WithoutAccess[]) {
    const says = ({ repository, missingPermissions: missing }: WithoutAccess) =>
      settingsStatus(
        "bad",
        missing.length
          ? `${repository}: the ${app} needs Read and write access to ${missing.join(", ")}`
          : `${repository}: the ${app} has no access`,
      );
    fill(
      access,
      entries.length
        ? settingsRow(
            {
              label: "Missing access",
              hint: `Paws can’t work on these repositories. Change the access on ${label}, then reload this page.`,
            },
            `<div class="settings-stack">${entries.map(says).join("")}</div><div class="settings-buttons">${permissionsLink()}</div>`,
          )
        : "",
    );
  }
  /* Why: What Paws saved stays in use while the code host doesn't answer, so the page still shows it. */
  async function paintSaved() {
    const response = await fetch("/api/workspaces/repositories", { cache: "no-store" });
    const saved = response.ok ? ((await response.json()) as { repositories?: Mapping[] }) : null;
    const names = [...new Set((saved?.repositories ?? []).map((entry) => entry.repository))];
    if (!names.length) return;
    renderMarkup(
      editor,
      settingsRow(
        {
          label: "Saved repositories",
          hint: `${label} didn’t answer, so you can’t change them now. Paws keeps them.`,
        },
        `<ul class="settings-stack" data-saved-repositories>${names.map((name) => `<li>${esc(name)}</li>`).join("")}</ul>`,
      ),
    );
  }
  async function load(selected?: string) {
    if (pending) return;
    pending = true;
    setControls(true);
    showFeedback("");
    paintActions();
    try {
      const healthResponse = await fetch(CONNECTION, { cache: "no-store" });
      const health = (await healthResponse.json().catch((caughtError2) => {
        journalCaught(caughtError2, "code-host-repositories.load.json", null);
        return null;
      })) as {
        status?: string;
        requiresSignIn?: boolean;
        installationUrl?: string;
        repositoryCount?: number;
        withoutAccess?: WithoutAccess[];
        lastDelivery?: GitHubDelivery;
        error?: string;
      } | null;
      if (!healthResponse.ok || !health)
        throw new Error(
          health?.error ?? `${label} could not be checked. Refresh repositories to try again.`,
          { cause: health?.error ? "server" : undefined },
        );
      if (health.status === "setup_required") {
        catalog = null;
        fill(actions, "");
        renderMarkup(editor, "");
        showConnection();
        showStatus("attention", "Setup needed", `Set up the ${app} first, then reload this page.`);
        return;
      }
      installRequired = false;
      installationUrl = health.installationUrl && hostUrl(host, health.installationUrl);
      paintAccess(health.withoutAccess ?? []);
      requiresSignIn = health.requiresSignIn === true;
      if (requiresSignIn) {
        connected = false;
        catalog = null;
        renderMarkup(editor, "");
        showConnection();
        showStatus("attention", `Sign in again to manage ${label} repositories`);
      } else {
        let data = await request(
          `${SETUP}${selected ? `?installationId=${encodeURIComponent(selected)}` : ""}`,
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
            data = await request(`${SETUP}?installationId=${encodeURIComponent(account.id)}`);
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
            `${updated}${githubDeliveryLine(label, health.lastDelivery)}`.trim(),
          );
        } else if (catalog.signedIn)
          showStatus(
            "attention",
            "Choose the repositories Paws can work on",
            catalog.cached ? "" : `Signed in as @${catalog.login ?? ""}.`,
          );
        else
          showStatus("off", "Not connected", `Sign in with ${label} to choose your repositories.`);
        paintEditor();
        if (catalog.signedIn) {
          if (connectionPanel)
            connectionPanel.open =
              !catalog.teams?.length ||
              !!catalog.missingPermissions?.length ||
              !catalog.repositories?.length ||
              !!unavailableMappings().length ||
              !!connectionPanel.querySelector(
                "[name=privateKeyPem]:required, [name=webhookSecret]:required",
              );
          root.dispatchEvent(new Event("paws:code-host-signed-in"));
        } else showConnection();
      }
      paintActions();
    } catch (error) {
      journalCaught(error, "code-host-repositories.load.fetch", null);
      showConnection();
      connected = false;
      showStatus(
        "bad",
        `${label} connection unavailable`,
        error instanceof Error && error.cause === "server" ? error.message : "",
      );
      paintActions();
      if (!requiresSignIn)
        await paintSaved().catch((caught: unknown) =>
          journalCaught(caught, "code-host-repositories.load.saved", null),
        );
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
        sessionStorage.setItem("paws.settingsReturn", ownPage);
      } catch (caughtError3) {
        journalCaught(
          caughtError3,
          "code-host-repositories.initializeCodeHostRepositories.setItem",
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
      void authorize(SETUP, {})
        .catch((error: unknown) => {
          journalCaught(error, "code-host-repositories.initializeCodeHostRepositories.then", null);
          showFeedback(
            error instanceof Error ? error.message : `${label} sign-in could not start.`,
          );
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
    const expectedGeneration = catalog.generation;
    const mappings = structuredClone(selection);
    const previous = new Set(catalog.mappings.map(({ repository }) => repository));
    const added = [
      ...new Set(
        mappings.map(({ repository }) => repository).filter((name) => !previous.has(name)),
      ),
    ];
    pending = true;
    showSaveResult(null, "Saving repository access…");
    setControls(true);
    void request(SETUP, "PUT", { installationId, mappings, setupId, expectedGeneration })
      .then(async (data) => {
        if (await recoverInstallation(data)) {
          return;
        }
        pending = false;
        await load(installationId);
        showSaveResult("ok", "Repository access saved.");
        document.dispatchEvent(
          new CustomEvent("paws:repositories-changed", {
            detail: { repository: added.length === 1 ? added[0] : undefined },
          }),
        );
      })
      .catch((error: unknown) => {
        journalCaught(error, "code-host-repositories.initializeCodeHostRepositories.then", null);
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
  const onFocus = () => {
    if (waitingForInstall && section.isConnected && !section.hidden && !root.hidden) {
      waitingForInstall = false;
      void load();
    }
  };
  window.addEventListener("focus", onFocus);
  showStatus(null, `Checking ${label}…`);
  void load();
  return () => window.removeEventListener("focus", onFocus);
}
