import { journalCaught } from "../journal";
import { esc } from "./format";
import { loadWhenShown } from "./settings-loads";
import { settingsStatus } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsRow } from "./ui/design-markup";

const PATH = "/api/settings/linear-path";
const ID = "linear-path";
const MODES = {
  builtin: ["Built-in", "Paws uses its built-in Linear code."],
  watch: [
    "Built-in, compare with the plugin",
    "Nothing changes in Linear. Paws records what the plugin would have done.",
  ],
  plugin: ["Linear plugin", "New Linear events go to the plugin. You can switch back at any time."],
} as const;
const BEFORE_PLUGIN =
  "Send this workspace's new Linear events to the Linear plugin? You can switch back at any time.";

type Mode = keyof typeof MODES;
type View = {
  mode: Mode;
  pluginReady: boolean;
  watch?: { compared: number; matched: number };
};

function markup(view: View, busy: boolean, note: { text: string; bad?: boolean } | null) {
  const options = (Object.keys(MODES) as Mode[]).map(
    (mode) =>
      `<option value="${mode}"${mode === view.mode ? " selected" : ""}${mode === "plugin" && !view.pluginReady ? " disabled" : ""}>${MODES[mode][0]}</option>`,
  );
  const compared = view.watch?.compared ?? 0;
  const lines = [
    ...(view.pluginReady
      ? []
      : ["The Linear plugin isn't ready. Check the Linear connection, then restart Paws."]),
    ...(view.mode === "watch"
      ? [
          compared
            ? `${view.watch!.matched} of ${compared} events matched in the last 7 days.`
            : "No events compared yet.",
        ]
      : []),
  ];
  return settingsRow(
    { label: "Linear events", hint: MODES[view.mode][1], controlId: ID },
    `<select id="${ID}" aria-describedby="${ID}-hint"${busy ? " disabled" : ""}>${options.join("")}</select>${lines.map((line) => `<p class="ds-hint">${esc(line)}</p>`).join("")}${note ? `<div role="${note.bad ? "alert" : "status"}">${settingsStatus(note.bad ? "bad" : "ok", note.text)}</div>` : ""}`,
  );
}

export function mountLinearPathSetting(section: Element | null, csrfToken: string): void {
  if (!section) return;
  const root = document.createElement("div");
  section.append(root);
  let view: View | null = null;
  const paint = (busy: boolean, note: { text: string; bad?: boolean } | null = null) => {
    if (!root.isConnected) return;
    if (!view) {
      renderMarkup(
        root,
        `<div role="alert">${settingsStatus("bad", note?.text ?? "Could not load this setting.")}</div><button type="button" class="btn compact" data-linear-path-retry>Try again</button>`,
      );
      return;
    }
    renderMarkup(root, markup(view, busy, note), { preserveEdits: false });
    const select = root.querySelector<HTMLSelectElement>("#" + ID);
    if (select) select.value = view.mode;
  };
  const call = async (mode?: Mode): Promise<View> => {
    const response = await fetch(PATH, {
      cache: "no-store",
      ...(mode
        ? {
            method: "PUT",
            headers: { "content-type": "application/json", "x-paws-csrf": csrfToken },
            body: JSON.stringify({ mode }),
          }
        : {}),
    });
    const data = (await response.json()) as View & { error?: string };
    if (!response.ok) throw new Error(data.error ?? "Paws could not save this. Try again.");
    if (!Object.hasOwn(MODES, data.mode)) throw new Error("Could not load this setting.");
    return data;
  };
  const run = async (mode?: Mode) => {
    if (view) paint(true);
    try {
      if (mode) await call(mode);
      view = await call();
      paint(false, mode ? { text: "Saved" } : null);
    } catch (error) {
      journalCaught(error, "linear-path-setting", null);
      paint(false, { text: error instanceof Error ? error.message : "Try again.", bad: true });
    }
  };
  root.addEventListener("click", (event) => {
    if ((event.target as Element).closest("[data-linear-path-retry]")) void run();
  });
  root.addEventListener("change", (event) => {
    const mode = (event.target as HTMLSelectElement).value as Mode;
    if (!view || mode === view.mode) return;
    if (mode === "plugin" && !confirm(BEFORE_PLUGIN)) return paint(false);
    void run(mode);
  });
  loadWhenShown("integrations", () => void run());
}
