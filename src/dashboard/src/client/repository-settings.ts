import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import { renderMarkup } from "./theme";
import { onSettingsRoleChange, settingsAreEditable } from "./settings-pages";

type Access = {
  agentRead: boolean;
  mirrors: boolean;
  restartRequired?: boolean;
};
const PAWS_YAML_NOTE =
  '<p class="sub text-muted-foreground">VM size, Rulecheck mode and description are set in each repository\'s <code>.agents/paws.yaml</code>.</p>';

let repositoryMount: AbortController | undefined;

export function clearRepositorySettings(): void {
  repositoryMount?.abort();
  repositoryMount = undefined;
  const root = document.querySelector<HTMLElement>("#repositories-settings");
  if (!root) return;
  delete root.dataset.mounted;
  renderMarkup(root, "");
}

export function mountRepositorySettings(engine: string | null): void {
  const root = document.querySelector<HTMLElement>("#repositories-settings");
  if (!root || root.dataset.mounted) return;
  repositoryMount?.abort();
  const controller = new AbortController();
  repositoryMount = controller;
  const { signal } = controller;
  root.dataset.mounted = "true";
  onSettingsRoleChange(() => {
    controller.abort();
    if (!root.isConnected) return;
    delete root.dataset.mounted;
    mountRepositorySettings(engine);
  }, signal);
  let access: Access = { agentRead: true, mirrors: false };
  let busy = true;
  let loaded = false;
  let error = "";
  let message = "";
  const request = async <T>(path: string, body?: unknown): Promise<T> => {
    if (!engine) throw new Error("Connect to your Paws dashboard to load settings.");
    const response = await fetch(new URL(path, engine), {
      method: body === undefined ? "GET" : "PUT",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(body === undefined
          ? {}
          : { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  };
  const paint = () => {
    if (signal.aborted || !root.isConnected) return;
    const controls = `<section class="settings-section"><div class="settings-label"><h2>GitHub access</h2></div><div class="col">${[
      ["agentRead", "Agents may read the repository"],
      ["mirrors", "Use local mirrors"],
    ]
      .map(
        ([key, label]) =>
          `<label class="settings-inherit"><input type="checkbox" name="${key}" ${access[key as "agentRead" | "mirrors"] ? "checked" : ""}>${label}</label>`,
      )
      .join(
        "",
      )}${access.restartRequired ? '<p role="status">Restart Paws for Closeout policy reads to use the new mirrors setting.</p>' : ""}<button class="btn primary" type="submit" name="section" value="access">Save GitHub access</button></div></section>`;
    const github = settingsAreEditable()
      ? `<form><fieldset class="settings-fields" ${busy ? "disabled" : ""}>${loaded ? controls : ""}</fieldset>${busy ? '<p role="status">Loading settings…</p>' : ""}${error ? `<p class="err" role="alert">${esc(error)}</p>` : message ? `<p role="status">${esc(message)}</p>` : ""}</form>`
      : "";
    renderMarkup(root, `${github}${PAWS_YAML_NOTE}`);
  };
  const draft = () => {
    const data = new FormData(root.querySelector("form")!);
    access = { ...access, agentRead: data.has("agentRead"), mirrors: data.has("mirrors") };
  };
  const listen = (type: string, handler: EventListener) =>
    root.addEventListener(type, handler, { signal });
  listen("change", (event) => {
    const form = (event.target as HTMLInputElement).form;
    if (form && form === root.querySelector("form") && loaded && !busy) draft();
  });
  listen("submit", (event) => {
    event.preventDefault();
    if (!settingsAreEditable() || busy || !loaded) return;
    draft();
    void run(async () => {
      access = await request<Access>("/api/settings/github-access", {
        agentRead: access.agentRead,
        mirrors: access.mirrors,
      });
      message = "Settings saved.";
    });
  });
  async function run(action: () => Promise<void>) {
    busy = true;
    error = message = "";
    paint();
    try {
      await action();
    } catch (e) {
      error = e instanceof Error ? e.message : "Could not update settings.";
    }
    busy = false;
    paint();
  }
  if (!settingsAreEditable()) {
    busy = false;
    paint();
    return;
  }
  void run(async () => {
    access = await request<Access>("/api/settings/github-access");
    loaded = true;
  });
}
