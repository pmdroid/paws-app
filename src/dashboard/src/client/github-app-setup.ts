import { createElement } from "react";
import { AppLinks } from "./registration-links";
import { esc } from "./format";
import { githubUrl } from "./github-url";
import { plainMarkup, settingsButtons, settingsInput, settingsSubmitRow } from "./settings-forms";
import { settingsStatus, settingsTable } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsFold, settingsRow, settingsSection } from "./ui/design-markup";

export async function initializeGitHubAppSetup(
  root: HTMLElement,
  csrfToken: string,
  proceed: (hasWebhookSecret: boolean) => void,
  localOwner = false,
) {
  const section = document.createElement("section");
  section.id = "workspace-github-integration";
  root.append(section);
  const connection = (controls: string, hint?: string) =>
    settingsRow({ label: "GitHub App", ...(hint ? { hint } : {}) }, controls);
  renderMarkup(
    section,
    `<div>${settingsSection("GitHub")}${connection('<p class="ds-hint" role="status">Checking GitHub App…</p>')}</div>`,
  );
  async function load() {
    const data = await readAppSetup();
    const editing = data.configured;
    const hasWebhookSecret = editing && !data.needsWebhookSecret;
    if (editing) {
      section.remove();
      proceed(hasWebhookSecret);
      if (!data.canManage) return;
      const settings = root.querySelector("[data-github-secrets]");
      if (!settings) return;
      section.removeAttribute("id");
      settings.prepend(section);
    }
    const input = (name: string, label: string, attributes: string) =>
      settingsInput({
        id: `github-app-${name}`,
        label,
        attributes: `name="${name}" ${attributes}`,
      });
    const hasKey = editing && !data.needsPrivateKey;
    const collapsed = data.canManage && (editing || !root.matches("[data-setup-github]"));
    const status = !editing
      ? settingsStatus("off", "Not configured")
      : hasKey && hasWebhookSecret
        ? settingsStatus("ok", "Configured")
        : settingsStatus("attention", "Credentials needed");
    const toggle = settingsButtons(
      `<button class="btn${editing ? "" : " primary"}" type="button" data-github-app-setup-toggle aria-controls="workspace-github-app-setup" aria-expanded="false">${editing ? "Edit" : "Set up"} GitHub App</button>`,
    );
    const permissions = Object.entries(data.permissions);
    const requirements = settingsFold(
      {
        id: "github-app-requirements",
        label: "Required permissions and events",
        value: `${permissions.length} permissions, ${data.events.length} events`,
      },
      settingsRow(
        { label: "Permissions" },
        settingsTable({
          label: "Required permissions",
          columns: [{ label: "Permission" }, { label: "Access" }],
          rows: permissions.map(([name, access]) => ({ cells: [esc(name), esc(access)] })),
          empty: "No permissions are required.",
        }),
      ) + settingsRow({ label: "Events" }, `<span>${data.events.map(esc).join(", ")}</span>`),
    );
    const submitLabel = localOwner ? "Save GitHub App" : "Verify and save with GitHub";
    const fields =
      input(
        "appId",
        "App ID",
        `type="text" inputmode="numeric" pattern="[1-9][0-9]{0,19}" value="${esc(data.appId ?? "")}" required`,
      ) +
      input(
        "clientId",
        "OAuth client ID",
        `type="text" value="${esc(data.clientId ?? "")}" ${editing ? "readonly" : "required"}`,
      ) +
      input(
        "clientSecret",
        "OAuth client secret",
        `type="password" ${editing ? 'placeholder="Saved"' : "required"}`,
      ) +
      settingsInput({
        id: "github-app-keyFile",
        label: hasKey ? "Replace private key (PEM)" : "Private key (PEM)",
        attributes: 'name="privateKeyPem" type="file" accept=".pem"' + (hasKey ? "" : " required"),
      }) +
      (hasWebhookSecret
        ? ""
        : input("webhookSecret", "Webhook secret", 'type="password" required')) +
      settingsSubmitRow(
        `<div role="alert" data-error hidden></div><div class="settings-buttons"><button class="btn primary" type="submit">${submitLabel}</button></div>`,
      );
    const webhook =
      data.webhookUrl === null
        ? settingsRow(
            {
              label: "Webhook URL",
              hint: "To give GitHub one, set PAWS_WEBHOOK_URL and restart Paws (docs/webhook-address.md).",
            },
            "GitHub can't reach this Paws yet.",
          )
        : settingsRow(
            { label: "Webhook URL" },
            `<code class="break-all">${esc(data.webhookUrl)}</code>`,
          );
    const callbacks = settingsRow(
      { label: "Callback URLs", hint: "Register both URLs in your GitHub App settings." },
      `<div class="settings-stack">${localOwner ? "" : `<code class="break-all">${esc(window.location.origin)}/auth/github/callback</code>`}<code class="break-all">${esc(window.location.origin)}/auth/github-app/callback</code><code class="break-all">${esc(window.location.origin)}/auth/github-attribution/callback</code></div>`,
    );
    const instructions = editing
      ? "Leave fields marked Saved blank to keep their values."
      : "Enter the credentials from your GitHub App settings.";
    const hint = data.canManage
      ? instructions + (localOwner ? "" : " Sign in with GitHub to confirm changes.")
      : "Ask a workspace admin to configure the GitHub App.";
    renderMarkup(
      section,
      `<div>${editing ? "" : settingsSection("GitHub")}${connection(
        status + (collapsed ? toggle : ""),
        hint,
      )}<div id="workspace-github-app-setup"${collapsed ? " hidden" : ""}><div data-registration></div>${callbacks}${webhook}${requirements}${data.canManage ? plainMarkup(`<form autocomplete="off">${fields}</form>`) : ""}</div></div>`,
    );
    const place = section.querySelector<HTMLElement>("[data-registration]");
    if (place && data.canManage && !editing)
      renderMarkup(
        place,
        createElement(AppLinks, { data, local: localOwner, label: "Register GitHub App" }),
      );
    const form = section.querySelector("form");
    if (!form) return;

    const error = form.querySelector<HTMLElement>("[data-error]")!;
    const say = (text: string) => {
      renderMarkup(error, text ? settingsStatus("bad", text) : "");
      error.hidden = text === "";
    };
    section.querySelector("[data-github-app-setup-toggle]")?.addEventListener("click", (event) => {
      const panel = section.querySelector<HTMLElement>("#workspace-github-app-setup")!;
      panel.hidden = !panel.hidden;
      if (panel.hidden) {
        form.reset();
        say("");
      }
      (event.currentTarget as HTMLElement).setAttribute("aria-expanded", String(!panel.hidden));
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void (async () => {
        const button = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
        button.disabled = true;
        button.textContent = "Checking GitHub App…";
        say("");
        try {
          await saveAppSetup(form, csrfToken, hasKey, localOwner);
        } catch (caught) {
          say((caught as Error).message);
        } finally {
          button.disabled = false;
          button.textContent = submitLabel;
        }
      })();
    });
  }
  try {
    await load();
  } catch {
    renderMarkup(
      section,
      `<div>${settingsSection("GitHub")}${connection(`<div role="alert">${settingsStatus("bad", "GitHub setup could not be checked")}</div>${settingsButtons('<button class="btn" type="button">Try again</button>')}`)}</div>`,
    );
    section.querySelector("button")!.addEventListener("click", () => {
      section.remove();
      void initializeGitHubAppSetup(root, csrfToken, proceed, localOwner);
    });
  }
}

export async function readAppSetup() {
  const response = await fetch("/api/workspaces/github-app", { cache: "no-store" });
  if (!response.ok) throw new Error("GitHub setup could not be checked. Try again.");
  return (await response.json()) as {
    configured: boolean;
    canManage: boolean;
    webhookUrl: string | null;
    permissions: Record<string, string>;
    events: string[];
    appId?: string;
    clientId?: string;
    needsPrivateKey?: boolean;
    needsWebhookSecret?: boolean;
  };
}
export async function saveAppSetup(
  form: HTMLFormElement,
  csrfToken: string,
  hasKey: boolean,
  localOwner: boolean,
) {
  const file = form.elements.namedItem("privateKeyPem") as HTMLInputElement;
  const values = new FormData(form);
  const key = file.files?.[0];
  values.delete("privateKeyPem");
  if (key) {
    if (!/\.pem$/i.test(key.name) || !key.size || key.size > 8192)
      throw new Error("Choose a non-empty .pem file no larger than 8 KB.");
    const pem = await key.text();
    if (file.files?.[0] !== key) throw new Error("The key changed. Submit again.");
    values.set("privateKeyPem", pem);
  } else if (!hasKey) throw new Error("Choose a private key file.");
  const body = Object.fromEntries(
    ["appId", "clientId", "clientSecret", "privateKeyPem", "webhookSecret"]
      .filter((name) => values.get(name))
      .map((name) => [name, values.get(name)]),
  );
  const saved = await fetch("/api/workspaces/github-app", {
    method: "POST",
    headers: { "content-type": "application/json", "x-paws-csrf": csrfToken },
    body: JSON.stringify(body),
  });
  if (!saved.ok) {
    const failure = await saved.json();
    throw new Error(failure.error ?? "GitHub App could not be saved.");
  }
  form.reset();
  const result = (await saved.json()) as { configured?: boolean; redirect?: string };
  if (localOwner) {
    if (!result.configured) throw new Error("GitHub App could not be saved.");
    window.location.reload();
  } else window.location.assign(githubUrl(result.redirect ?? ""));
}
