import { envNote, envVariable, type FieldSources } from "./env-source";
import { esc } from "./format";
import { plainMarkup, settingsButtons, settingsInput, settingsSubmitRow } from "./settings-forms";
import { settingsStatus, settingsTable } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsFold, settingsRow, settingsSection } from "./ui/design-markup";

export async function initializeGitHubAppSetup(
  root: HTMLElement,
  csrfToken: string,
  proceed: (sources?: FieldSources) => void,
) {
  const section = document.createElement("section");
  section.id = "workspace-github-integration";
  section.dataset.settingsPage = "integrations";
  root.append(section);
  const connection = (controls: string, hint?: string) =>
    settingsSection("GitHub") +
    settingsRow({ label: "GitHub App", ...(hint ? { hint } : {}) }, controls);
  renderMarkup(
    section,
    `<div>${connection('<p class="ds-hint" role="status">Checking GitHub App…</p>')}</div>`,
  );
  async function load() {
    const response = await fetch("/api/workspaces/github-app", { cache: "no-store" });
    if (!response.ok) throw new Error("GitHub setup could not be checked. Try again.");
    const data = (await response.json()) as {
      configured: boolean;
      canManage: boolean;
      webhookUrl: string | null;
      permissions: Record<string, string>;
      events: string[];
      sources?: FieldSources;
    };
    const variable = (name: string) =>
      envVariable(data.sources, name === "privateKeyPem" ? "privateKeyPath" : name);
    const input = (name: string, label: string, type: "text" | "password", more = "") => {
      const set = variable(name);
      return settingsInput({
        id: `github-app-${name}`,
        label,
        attributes: `name="${name}" type="${type}"${more}${set ? " readonly" : " required"}`,
        ...(set ? { note: envNote(set) } : {}),
      });
    };
    const pemVariable = variable("privateKeyPem");
    if (data.configured) {
      section.remove();
      proceed(data.sources);
      return;
    }
    const collapsed = data.canManage && !root.matches("[data-setup-github]");
    const status = settingsStatus("off", "Not configured");
    const toggle = settingsButtons(
      '<button class="btn primary" type="button" data-github-app-setup-toggle aria-controls="workspace-github-app-setup" aria-expanded="false">Set up GitHub App</button>',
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
    const fields =
      input("appId", "App ID", "text", ' inputmode="numeric"') +
      input("clientId", "OAuth client ID", "text") +
      input("clientSecret", "OAuth client secret", "password") +
      settingsRow(
        { label: "Private key PEM", controlId: "github-app-privateKeyPem" },
        `<textarea id="github-app-privateKeyPem" name="privateKeyPem" rows="6" spellcheck="false"${pemVariable ? " readonly" : " required"}></textarea>${pemVariable ? envNote(pemVariable) : ""}`,
      ) +
      (pemVariable
        ? ""
        : settingsInput({
            id: "github-app-keyFile",
            label: "Or upload a private key",
            attributes: 'name="keyFile" type="file" accept=".pem"',
          })) +
      input("webhookSecret", "Webhook secret", "password") +
      settingsSubmitRow(
        '<div role="alert" data-error hidden></div><div class="settings-buttons"><button class="btn primary" type="submit">Save GitHub App</button></div>',
      );
    const webhook =
      data.webhookUrl === null
        ? settingsRow(
            {
              label: "Webhook URL",
              hint: "To give GitHub one, set PAWS_WEBHOOK_PORT and PAWS_WEBHOOK_URL and restart Paws.",
            },
            "GitHub can't reach this Paws yet.",
          )
        : settingsRow(
            { label: "Webhook URL" },
            `<code class="break-all">${esc(data.webhookUrl)}</code>`,
          );
    renderMarkup(
      section,
      `<div>${connection(
        status + (collapsed ? toggle : ""),
        data.canManage
          ? "Enter the credentials from your GitHub App settings."
          : "Ask a workspace admin to configure the GitHub App.",
      )}<div id="workspace-github-app-setup"${collapsed ? " hidden" : ""}>${webhook}${requirements}${data.canManage ? plainMarkup(`<form autocomplete="off">${fields}</form>`) : ""}</div></div>`,
    );
    section.querySelector("[data-github-app-setup-toggle]")?.addEventListener("click", (event) => {
      const panel = section.querySelector<HTMLElement>("#workspace-github-app-setup")!;
      panel.hidden = !panel.hidden;
      (event.currentTarget as HTMLElement).setAttribute("aria-expanded", String(!panel.hidden));
    });
    const form = section.querySelector("form");
    if (!form) return;
    const pem = form.elements.namedItem("privateKeyPem") as HTMLTextAreaElement;
    const file = form.elements.namedItem("keyFile") as HTMLInputElement | null;
    const error = form.querySelector<HTMLElement>("[data-error]")!;
    const say = (text: string) => {
      renderMarkup(error, text ? settingsStatus("bad", text) : "");
      error.hidden = text === "";
    };
    file?.addEventListener("change", () => {
      void (async () => {
        try {
          if (file?.files?.[0]) {
            if (file.files[0].size > 12000)
              throw new Error("Choose a PEM file smaller than 12 KB.");
            pem.value = await file.files[0].text();
          }
        } catch (caught) {
          say((caught as Error).message);
        }
      })();
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void (async () => {
        event.preventDefault();
        const button = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
        button.disabled = true;
        button.textContent = "Checking GitHub App…";
        say("");
        try {
          const values = new FormData(form);
          const body = Object.fromEntries(
            ["appId", "clientId", "clientSecret", "privateKeyPem", "webhookSecret"]
              .filter((name) => !variable(name))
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
          section.remove();
          proceed();
        } catch (caught) {
          say((caught as Error).message);
          button.disabled = false;
          button.textContent = "Save GitHub App";
        }
      })();
    });
  }
  try {
    await load();
  } catch {
    renderMarkup(
      section,
      `<div>${connection(`<div role="alert">${settingsStatus("bad", "GitHub setup could not be checked")}</div>${settingsButtons('<button class="btn" type="button">Try again</button>')}`)}</div>`,
    );
    section.querySelector("button")!.addEventListener("click", () => {
      section.remove();
      void initializeGitHubAppSetup(root, csrfToken, proceed);
    });
  }
}
