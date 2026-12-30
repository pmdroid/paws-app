import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import { actionStyle } from "./work-pages";
import { readCsrfToken } from "./csrf";

const choices = {
  green_and_quiet: "Green CI and quiet period",
  checks_passed: "Paws checks pass",
  never: "Manual only",
};
type Choice = { mode: keyof typeof choices; minutes: number };

export function initializePullRequests(root: HTMLElement, engine: string) {
  const endpoint = new URL("/api/settings/pull-request-ready", engine);
  const editor = settingsRow(
    {
      label: "Mark pull requests ready for review",
      controlId: "workspace-ready",
      hint: "Applies to repositories that omit merge.ready_for_review in .agents/paws.yaml.",
    },
    `<form hidden><select id="workspace-ready">${Object.entries(choices)
      .map(([mode, label]) => `<option value="${mode}">${label}</option>`)
      .join("")}</select>
 <label>Quiet period in minutes <input type="number" min="1" max="120" required></label>
 <button type="submit" ${actionStyle("outline")}>Save default</button></form>`,
  );
  renderMarkup(
    root,
    `${settingsSection("Draft pull requests")}${editor}<p class="ds-hint" role="status"></p>`,
  );
  const form = root.querySelector("form")!;
  const select = form.querySelector("select")!;
  const minutes = form.querySelector("input")!;
  const status = root.querySelector<HTMLElement>('[role="status"]')!;
  const button = form.querySelector("button")!;
  function update() {
    minutes.disabled = select.value !== "green_and_quiet";
    minutes.parentElement!.hidden = minutes.disabled;
  }
  select.addEventListener("change", update);
  async function request(body?: string) {
    button.disabled = true;
    status.textContent = body ? "Saving…" : "Loading…";
    try {
      const response = await fetch(
        endpoint,
        body
          ? {
              method: "PUT",
              headers: {
                "Content-Type": "application/json",
                "x-paws-csrf": readCsrfToken(document),
              },
              body,
            }
          : { cache: "no-store" },
      );
      if (!response.ok) throw new Error();
      const data = (await response.json()) as Choice;
      select.value = data.mode;
      minutes.value = String(data.minutes);
      update();
      form.hidden = false;
      status.textContent = body ? "Workspace default saved." : "";
    } catch {
      status.textContent = body
        ? "Could not save the default. Try again."
        : "Could not load the default. Reload to try again.";
    } finally {
      button.disabled = false;
    }
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void request(JSON.stringify({ mode: select.value, minutes: minutes.valueAsNumber }));
  });
  void request();
}
