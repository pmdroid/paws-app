import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import { actionStyle } from "./work-pages";
import { onSettingsVisit } from "./settings-loads";

const choices = {
  green_and_quiet: "Green CI and no new comments",
  checks_passed: "Paws checks pass",
  never: "Never, I do it myself",
};
type Choice = { mode: keyof typeof choices; minutes: number };
type Settings = { defaults: Choice; personal: Choice | null };
const endpoint = "/api/settings/pull-request-ready";
export function initializePullRequests(
  root: HTMLElement,
  session: { csrfToken: string; role: string },
) {
  const section = document.createElement("section");
  section.className = "pull-ready-settings";
  root.append(section);
  const editor = (workspace: boolean) => {
    const id = workspace ? "workspace-ready" : "personal-ready";
    return settingsRow(
      {
        label: workspace ? "Workspace default" : "Mark pull requests ready for review",
        controlId: id,
        hint: workspace
          ? "Applies to people who use the default and to scheduled work."
          : "The quiet period restarts after a push or a new comment.",
      },
      `<form id="${id}-form"><select id="${id}">${workspace ? "" : '<option value="">Use workspace default</option>'}${Object.entries(
        choices,
      )
        .map(([mode, label]) => `<option value="${mode}">${label}</option>`)
        .join("")}</select>
 <label>Quiet period in minutes <input type="number" min="1" max="120" required></label>
 <button type="submit" ${actionStyle("outline")}>Save</button></form>`,
    );
  };
  const admin = session.role === "admin";
  renderMarkup(
    section,
    `<div>${settingsSection("Pull requests")}<p class="ds-hint" data-default></p>${editor(false)}${admin ? editor(true) : ""}<p role="status"></p></div>`,
  );
  const status = section.querySelector<HTMLElement>('[role="status"]')!;
  const forms = Array.from(section.querySelectorAll("form"));
  const show = (data: Settings) => {
    const { defaults, personal } = data;
    section.querySelector("[data-default]")!.textContent =
      "Workspace default · " +
      choices[defaults.mode] +
      (defaults.mode === "green_and_quiet" ? ` for ${defaults.minutes} minutes` : "");
    forms.forEach((form, i) => {
      const select = form.querySelector("select")!;
      const minutes = form.querySelector("input")!;
      select.value = i ? defaults.mode : (personal?.mode ?? "");
      minutes.value = String((i ? defaults : (personal ?? defaults)).minutes);
      select.dispatchEvent(new Event("change"));
      form.hidden = false;
    });
  };
  async function request(body?: string) {
    status.textContent = body ? "Saving…" : "Loading…";
    try {
      const response = await fetch(
        endpoint,
        body
          ? {
              method: "PUT",
              headers: { "Content-Type": "application/json", "x-paws-csrf": session.csrfToken },
              body,
            }
          : { cache: "no-store" },
      );
      if (!response.ok) throw new Error();
      show((await response.json()) as Settings);
      status.textContent = body ? "Saved." : "";
    } catch {
      status.textContent = body
        ? "Could not save the setting. Try again."
        : "Could not load pull request settings.";
    }
  }
  forms.forEach((form, i) => {
    form.hidden = true;
    const select = form.querySelector("select")!;
    const minutes = form.querySelector("input")!;
    select.addEventListener("change", () => {
      minutes.disabled = select.value !== "green_and_quiet";
      minutes.parentElement!.hidden = minutes.disabled;
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void request(
        JSON.stringify({
          workspace: i === 1,
          choice: select.value
            ? { mode: select.value, minutes: minutes.disabled ? 10 : minutes.valueAsNumber }
            : null,
        }),
      );
    });
  });
  onSettingsVisit("account", (shown) => {
    if (shown) void request();
  });
}
