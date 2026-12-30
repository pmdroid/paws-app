import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import { settingsStatus, settingsTable } from "./settings-markup";
import { paintSaveBar } from "./settings-save-bar";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";

type Settings = {
  template: string | null;
  defaultTemplate: string;
  placeholders: string[];
};
type Preview = { text: string; total: number; sections: { name: string; characters: number }[] };

type Action = "load" | "save" | "reset" | "preview";

const BUSY: Record<Action, string> = {
  load: "Loading brief settings…",
  save: "Saving the template…",
  reset: "Restoring the built-in template…",
  preview: "Preparing the preview…",
};

function previewMarkup(preview: Preview): string {
  return `<div>${preview.total} characters in total</div>${settingsTable({
    label: "Preview sections",
    columns: [{ label: "Section" }, { label: "Characters", end: true }],
    rows: preview.sections.map((section) => ({
      cells: [esc(section.name), String(section.characters)],
    })),
    empty: "The template has no sections.",
  })}<pre>${esc(preview.text)}</pre>`;
}

function loadingMarkup(error: string): string {
  return `<div class="settings-list">${
    error
      ? `<div role="alert">${settingsStatus("bad", error)}</div><button class="btn" type="button" data-brief="reload">Try again</button>`
      : `<div class="settings-empty" role="status">${BUSY.load}</div>`
  }</div>`;
}

export function createBriefSettings() {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let data: Settings | null = null;
  let identifier = "";
  let template = "";
  let error = "";
  let previewError = "";
  let message = "";
  let preview: Preview | null = null;
  let busy: Action | null = null;
  let generation = 0;
  const effective = () => data?.template ?? data?.defaultTemplate ?? "";
  const paintBar = () => {
    if (root?.isConnected)
      paintSaveBar("brief", data && { busy: busy && BUSY[busy], error, saved: message });
  };
  const paint = (preserveEdits = true) => {
    if (!root) return;
    const heading = settingsSection("Agent brief");
    const disabled = busy ? " disabled" : "";
    const custom = data !== null && data.template !== null;
    renderMarkup(
      root,
      data
        ? `<section data-workspace-status="Brief configured"><form id="brief-settings-form"><fieldset${disabled}>${settingsRow(
            {
              label: "Template",
              controlId: "brief-template",
              help: "Every coding agent starts from this text.",
            },
            `<textarea id="brief-template" name="brief-template" rows="2" spellcheck="false" aria-describedby="brief-template-hint">${esc(template)}</textarea><p class="ds-hint">${custom ? "Customized for this workspace" : "Built-in default"}</p>${custom ? '<button class="btn" type="button" data-brief="reset">Reset to built-in</button>' : ""}`,
          )}${
            data.placeholders.length
              ? settingsRow(
                  {
                    label: "Insert a placeholder",
                    help: "Paws replaces each one when it writes the brief.",
                  },
                  `<div class="settings-placeholders">${data.placeholders.map((name) => `<button type="button" class="mono" data-brief-placeholder="${esc(name)}">${esc(`{{${name}}}`)}</button>`).join(" ")}</div>`,
                )
              : ""
          }</fieldset></form><form id="brief-preview-form"><fieldset${disabled}>${settingsRow(
            {
              label: "Preview",
              help: "Uses the text above, saved or not, with the values of one work item.",
            },
            `<input name="brief-identifier" aria-label="Work item" value="${esc(identifier)}" placeholder="Work item, such as PAS-864"><button class="btn" type="submit">Preview</button>${previewError ? `<div role="alert">${settingsStatus("bad", previewError)}</div>` : ""}${preview ? previewMarkup(preview) : ""}`,
          )}</fieldset></form></section>`
        : `<section>${heading}${loadingMarkup(error)}</section>`,
      { preserveEdits },
    );
    paintBar();
  };
  const request = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(new URL(path, engine!), {
      method,
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(body !== undefined
          ? { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }
          : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
    return result;
  };
  const run = async (action: Action) => {
    if (!engine || busy) return;
    const started = generation;
    busy = action;
    error = "";
    previewError = "";
    message = "";
    paint();
    let replaced = false;
    try {
      if (action === "load") {
        data = await request("/api/settings/brief");
        template = effective();
      } else if (action === "preview") {
        preview = await request("/api/settings/brief/preview", "POST", { template, identifier });
      } else {
        data = await request("/api/settings/brief", "PUT", {
          template: action === "reset" ? null : template,
        });
        template = effective();
        preview = null;
        replaced = true;
        message =
          action === "reset"
            ? "Workspace template cleared. Using the built-in default."
            : "Template saved.";
      }
    } catch (e) {
      const problem = e instanceof Error ? e.message : "Could not load brief settings.";
      if (action === "preview") previewError = problem;
      else error = problem;
    }
    if (started !== generation) return;
    busy = null;
    paint(!replaced);
  };
  const input = (event: Event) => {
    const target = event.target as HTMLInputElement;
    if (target.name === "brief-template") {
      template = target.value;
      if (message || error) {
        message = error = "";
        paintBar();
      }
    }
    if (target.name === "brief-identifier") identifier = target.value;
  };
  const submit = (event: Event) => {
    event.preventDefault();
    void run((event.target as HTMLFormElement).id === "brief-preview-form" ? "preview" : "save");
  };
  const reset = (event: Event) => {
    if ((event.target as HTMLFormElement).id !== "brief-settings-form") return;
    event.preventDefault();
    if (busy) return;
    template = effective();
    error = message = "";
    paint(false);
  };
  const click = (event: Event) => {
    const placeholder = (event.target as Element).closest<HTMLElement>("[data-brief-placeholder]")
      ?.dataset.briefPlaceholder;
    const field = root?.querySelector<HTMLTextAreaElement>("#brief-template");
    if (placeholder && field && !busy) {
      field.setRangeText(`{{${placeholder}}}`, field.selectionStart, field.selectionEnd, "end");
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.focus();
      return;
    }
    const action = (event.target as Element).closest<HTMLElement>("[data-brief]")?.dataset.brief;
    if (action === "reset") void run("reset");
    if (action === "reload") void run("load");
  };
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("input", input);
      root?.removeEventListener("click", click);
      root?.removeEventListener("submit", submit);
      root?.removeEventListener("reset", reset);
      if (engine !== nextEngine) {
        generation++;
        data = null;
        busy = null;
      }
      root = next;
      engine = nextEngine;
      root.addEventListener("input", input);
      root.addEventListener("click", click);
      root.addEventListener("submit", submit);
      root.addEventListener("reset", reset);
      if (!engine) {
        error = "Connect to your Paws dashboard to manage brief settings.";
        paint();
      } else if (!data) void run("load");
      else paint();
    },
  };
}
