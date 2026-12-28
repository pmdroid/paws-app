import { journalCaught } from "../journal";
import { loadWhenShown, onSettingsVisit } from "./settings-loads";
import { paintSaveBar, type SaveBarState } from "./settings-save-bar";
import { settingsSubmitRow } from "./settings-forms";
import { renderMarkup } from "./theme";
import { settingsChoice, settingsRow, settingsSection } from "./ui/design-markup";

const levels = {
  quiet: ["Quiet", "Questions, the pull request and the final result."],
  standard: ["Standard", "Also Closeout, CI, review and merge progress."],
  detailed: ["Detailed", "Also the agent's own progress notes."],
} as const;

type Level = keyof typeof levels;
type Settings = { detail: Level | null; workspaceDefault: Level; mirrorQuestions?: boolean };

/* Why: Waits that need a person are announced at every level, because the work waits for an answer. */
const WAITING_NOTE =
  "At every level, questions appear on the issue in Paws and workspace webhooks announce them.";
const workspaceLabel = (level: Level) => `Use workspace default (${levels[level][0]})`;
const MIRROR_OFF_NOTE =
  "Questions are not posted to the Linear session. Answer them on the item's Paws session.";
const PREFIX = "linear-updates";
export type UpdateScope = "personal" | "workspace";
const CHOICE = "Updates on issues you delegate";

function radio(value: string, label: string, hint: string, checked: boolean): string {
  const id = `linear-updates-${value}`;
  return `<label class="ds-choice">
    <input id="${id}" type="radio" name="detail" value="${value}" aria-labelledby="${id}-label"${hint ? ` aria-describedby="${id}-hint"` : ""}${checked ? " checked" : ""}>
    <span class="ds-choice-mark ds-choice-radio" aria-hidden="true"></span>
    <span><span id="${id}-label" class="font-medium">${label}</span>${hint ? `<span id="${id}-hint" class="ds-hint">${hint}</span>` : ""}</span>
  </label>`;
}

function personalMarkup(settings: Settings): string {
  const choices = [
    ...Object.entries(levels).map(([value, [label, hint]]) =>
      radio(value, label, hint, settings.detail === value),
    ),
    radio("default", workspaceLabel(settings.workspaceDefault), "", settings.detail === null),
  ].join("");
  return settingsRow(
    { label: CHOICE, hint: WAITING_NOTE + " GitHub issues have no Linear updates." },
    `<div role="radiogroup" aria-label="${CHOICE}"><div data-design-primitive>${choices}</div></div>${
      settings.mirrorQuestions === false
        ? `<p class="ds-hint" data-linear-mirror-off>${MIRROR_OFF_NOTE}</p>`
        : ""
    }`,
  );
}

function workspaceMarkup(settings: Settings): string {
  const options = Object.entries(levels)
    .map(
      ([value, [label]]) =>
        `<option value="${value}"${settings.workspaceDefault === value ? " selected" : ""}>${label}</option>`,
    )
    .join("");
  return (
    settingsRow(
      {
        label: "Workspace default",
        controlId: "linear-updates-workspace",
        hint: "For everyone who uses the workspace default.",
      },
      `<select id="linear-updates-workspace" aria-describedby="linear-updates-workspace-hint">${options}</select>`,
    ) +
    settingsRow(
      {
        label: "Mirror questions to Linear",
        hint: "Questions can always be answered on the item's Paws session.",
      },
      settingsChoice({
        kind: "checkbox",
        id: "linear-updates-mirror",
        defaultChecked: settings.mirrorQuestions !== false,
        label: "Post questions, reminders and answers given in Paws to the Linear session",
      }),
    ) +
    settingsSubmitRow(
      '<button class="btn primary" type="submit">Save</button><p class="ds-hint empty:hidden" role="status"></p>',
    )
  );
}

export function initializeLinearSettings(root: HTMLElement, csrfToken: string, scope: UpdateScope) {
  const section = document.createElement("section");
  root.append(section);
  let visible = false;
  let bar: SaveBarState | null = null;

  function showBar(next: SaveBarState | null) {
    if (scope === "workspace") {
      section.querySelector('[role="status"]')!.textContent =
        next?.busy ?? next?.error ?? next?.saved ?? "";
      return;
    }
    bar = next;
    if (visible) paintSaveBar(PREFIX, bar);
  }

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
    renderMarkup(section, `<div>${settingsSection("Linear updates")}${content}</div>`);
  const paintForm = (settings: Settings) =>
    paint(
      `<div data-design-primitive><form id="${PREFIX}${scope === "workspace" ? "-workspace" : ""}-settings-form"><fieldset><div class="ds-markup-slot">${scope === "personal" ? personalMarkup(settings) : workspaceMarkup(settings)}</div></fieldset></form></div>`,
    );

  const chosen = () =>
    [...section.querySelectorAll<HTMLInputElement>("input[name=detail]")].find(
      (input) => input.checked,
    );

  function edited(settings: Settings): Settings {
    const choice = chosen()?.value;
    const workspace = section.querySelector<HTMLSelectElement>("#linear-updates-workspace");
    const mirror = section.querySelector<HTMLInputElement>("#linear-updates-mirror");
    return {
      detail: choice === "default" ? null : ((choice as Level | undefined) ?? settings.detail),
      workspaceDefault: (workspace?.value as Level | undefined) ?? settings.workspaceDefault,
      mirrorQuestions: mirror ? mirror.checked : settings.mirrorQuestions !== false,
    };
  }

  function changesTo(settings: Settings): Partial<Settings> {
    const next = edited(settings);
    const changes: Partial<Settings> = {};
    if (next.detail !== settings.detail) changes.detail = next.detail;
    if (next.workspaceDefault !== settings.workspaceDefault)
      changes.workspaceDefault = next.workspaceDefault;
    if (next.mirrorQuestions !== (settings.mirrorQuestions !== false))
      changes.mirrorQuestions = next.mirrorQuestions;
    return changes;
  }

  function show(settings: Settings) {
    paintForm(settings);
    const form = section.querySelector("form")!;
    const fields = form.querySelector("fieldset")!;
    form.addEventListener("change", () => {
      showBar(Object.keys(changesTo(settings)).length > 0 ? { busy: null } : null);
    });
    form.addEventListener("reset", (event) => {
      event.preventDefault();
      if (fields.disabled) return;
      show(settings);
      showBar(null);
      chosen()?.focus();
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (fields.disabled) return;
      const changes = changesTo(settings);
      if (Object.keys(changes).length === 0) return;
      fields.disabled = true;
      showBar({ busy: "Saving…" });
      void request(changes)
        .then((saved) => {
          show(saved);
          showBar({ busy: null, saved: "Linear updates saved." });
        })
        .catch((error: unknown) => {
          journalCaught(error, "linear-settings.save", null);
          fields.disabled = false;
          showBar({ busy: null, error: "Could not save Linear updates. Try again." });
        });
    });
  }

  async function load() {
    paint('<p class="settings-empty" role="status">Loading Linear updates…</p>');
    try {
      show(await request());
    } catch (error) {
      journalCaught(error, "linear-settings.load", null);
      paint(
        settingsRow(
          { label: scope === "personal" ? CHOICE : "Workspace default" },
          '<p role="alert">Could not load Linear updates.</p><button class="btn" type="button">Try again</button>',
        ),
      );
      section.querySelector("button")?.addEventListener("click", () => void load());
    }
  }

  if (scope === "personal")
    onSettingsVisit("connections", (shown) => {
      visible = shown;
      if (bar?.saved) bar = null;
      paintSaveBar(PREFIX, shown ? bar : null);
      // Why: An admin may have changed the workspace default on Integrations since the last visit.
      if (shown && bar === null) void load();
    });
  else loadWhenShown("integrations", () => void load());
}
