import { journalCaught } from "../journal";
import { loadWhenShown } from "./settings-loads";
import { renderMarkup } from "./theme";

const levels = {
  quiet: ["Quiet", "Questions, the pull request and the final result."],
  standard: ["Standard", "Also Closeout, CI, review and merge progress."],
  detailed: ["Detailed", "Also the agent's own progress notes."],
} as const;

type Level = keyof typeof levels;
type Settings = { detail: Level | null; workspaceDefault: Level; mirrorQuestions?: boolean };

/** Waits that need a person are announced at every level, because the work waits for an answer. */
const WAITING_NOTE =
  "At every level, a question waiting on you is listed under Needs your input on the Questions page, and workspace webhooks announce it.";
const workspaceLabel = (level: Level) => `Use workspace default (${levels[level][0]})`;
const MIRROR_OFF_NOTE =
  "Questions are not posted to the Linear session. Answer them on the item's Paws session.";

function radio(value: string, label: string, hint: string, checked: boolean): string {
  const id = `linear-updates-${value}`;
  return `<label class="ds-choice">
    <input id="${id}" type="radio" name="detail" value="${value}" aria-labelledby="${id}-label"${hint ? ` aria-describedby="${id}-hint"` : ""}${checked ? " checked" : ""}>
    <span class="ds-choice-mark ds-choice-radio" aria-hidden="true"></span>
    <span><span id="${id}-label" class="font-medium">${label}</span>${hint ? `<span id="${id}-hint" class="ds-hint">${hint}</span>` : ""}</span>
  </label>`;
}

export function initializeLinearSettings(root: HTMLElement, csrfToken: string, admin: boolean) {
  const section = document.createElement("section");
  section.dataset.settingsPage = "account";
  section.setAttribute("aria-labelledby", "linear-updates-title");
  root.append(section);

  async function request(changes?: Partial<Settings>): Promise<Settings> {
    const response = await fetch("/api/settings/linear-session", {
      method: changes ? "PUT" : "GET",
      cache: "no-store",
      headers: { "content-type": "application/json", "x-paws-csrf": csrfToken },
      body: JSON.stringify(changes),
    });
    if (!response.ok) throw new Error(`Linear updates request failed (${response.status}).`);
    return (await response.json()) as Settings;
  }

  const paint = (content: string) =>
    renderMarkup(
      section,
      `<div class="ds-settings-section"><h2 id="linear-updates-title" class="text-[length:var(--t-head)]!">Linear updates</h2>${content}</div>`,
    );
  function show(settings: Settings) {
    paint(
      `<form><fieldset>
          <div class="ds-setting">
            <div><span id="linear-updates-choice">Updates on issues you delegate</span></div>
            <div class="ds-controls" role="radiogroup" aria-labelledby="linear-updates-choice">
              ${Object.entries(levels)
                .map(([value, [label, hint]]) =>
                  radio(value, label, hint, settings.detail === value),
                )
                .join("")}
              ${radio("default", workspaceLabel(settings.workspaceDefault), "", settings.detail === null)}
              <p class="ds-hint" data-waiting-note>${WAITING_NOTE}</p>
            </div>
          </div>
          ${
            admin
              ? `<div class="ds-setting"><div><label for="linear-updates-workspace">Workspace default</label></div>
            <div class="ds-controls"><select id="linear-updates-workspace">
              ${Object.entries(levels)
                .map(
                  ([value, [label]]) =>
                    `<option value="${value}"${settings.workspaceDefault === value ? " selected" : ""}>${label}</option>`,
                )
                .join("")}
            </select></div></div>`
              : ""
          }
          ${
            admin
              ? `<div class="ds-setting"><div><span id="linear-updates-mirror-label">Mirror questions to Linear</span></div>
            <div class="ds-controls"><label class="ds-choice"><input id="linear-updates-mirror" type="checkbox" role="switch" aria-labelledby="linear-updates-mirror-label" aria-describedby="linear-updates-mirror-hint"${settings.mirrorQuestions === false ? "" : " checked"}><span class="ds-choice-mark ds-choice-toggle" aria-hidden="true"></span><span class="min-w-0">Post questions, reminders and answers given in Paws to the Linear session</span></label>
            <p class="ds-hint" id="linear-updates-mirror-hint">Questions can always be answered on the item's Paws session.</p></div></div>`
              : settings.mirrorQuestions === false
                ? `<p class="ds-hint" data-linear-mirror-off>${MIRROR_OFF_NOTE}</p>`
                : ""
          }
          <div class="row"><button class="btn" type="submit">Save Linear updates</button>
            <p class="empty:hidden" role="status"></p></div>
        </fieldset></form>`,
    );
    const form = section.querySelector("form")!;
    const fields = form.querySelector("fieldset")!;
    const feedback = form.querySelector('[role="status"]')!;
    const workspace = form.querySelector<HTMLSelectElement>("select");
    const mirror = form.querySelector<HTMLInputElement>("#linear-updates-mirror");
    form.addEventListener("change", () => {
      feedback.textContent = "";
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const choice = form.querySelector<HTMLInputElement>("input:checked")?.value;
      if (!choice || fields.disabled) return;
      const detail = choice === "default" ? null : (choice as Level);
      const workspaceDefault = workspace?.value as Level | undefined;
      const changes: Partial<Settings> = {};
      if (detail !== settings.detail) changes.detail = detail;
      if (workspaceDefault && workspaceDefault !== settings.workspaceDefault)
        changes.workspaceDefault = workspaceDefault;
      if (mirror && mirror.checked !== (settings.mirrorQuestions !== false))
        changes.mirrorQuestions = mirror.checked;
      if (Object.keys(changes).length === 0) return;
      fields.disabled = true;
      feedback.textContent = "Saving…";
      void request(changes)
        .then((saved) => {
          settings = saved;
          if (workspace) workspace.value = saved.workspaceDefault;
          if (mirror) mirror.checked = saved.mirrorQuestions !== false;
          form.querySelector("#linear-updates-default-label")!.textContent = workspaceLabel(
            saved.workspaceDefault,
          );
          feedback.textContent = "Linear updates saved.";
        })
        .catch((error: unknown) => {
          journalCaught(error, "linear-settings.save", null);
          feedback.textContent = "Could not save Linear updates. Try again.";
        })
        .finally(() => {
          fields.disabled = false;
        });
    });
  }

  async function load() {
    paint('<p role="status">Loading Linear updates…</p>');
    try {
      show(await request());
    } catch (error) {
      journalCaught(error, "linear-settings.load", null);
      paint(
        '<p role="alert">Could not load Linear updates.</p><button class="btn" type="button">Try again</button>',
      );
      section.querySelector("button")?.addEventListener("click", () => void load());
    }
  }

  loadWhenShown("account", () => void load());
}
