import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import { renderMarkup } from "./theme";

type Settings = {
  template: string | null;
  defaultTemplate: string;
  placeholders: string[];
};
type Preview = { text: string; total: number; sections: { name: string; characters: number }[] };

export function createBriefSettings() {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let data: Settings | null = null;
  let identifier = "";
  let template = "";
  let error = "";
  let message = "";
  let preview: Preview | null = null;
  let busy = false;
  let generation = 0;
  const effective = () => data?.template ?? data?.defaultTemplate ?? "";
  const paint = () => {
    if (!root) return;
    if (!data) {
      renderMarkup(
        root,
        `<section class="settings-section"><p role="${error ? "alert" : "status"}">${esc(error || "Loading brief settings…")}</p></section>`,
      );
      return;
    }
    const custom = data.template !== null;
    renderMarkup(
      root,
      `<section class="settings-section"><div class="settings-label"><h2>Agent brief</h2></div><div class="col">
      <p>${custom ? "Customized for this workspace" : "Built-in default"}</p>
      <details id="brief-editor"><summary class="btn">Edit brief</summary><div class="col">
      <label for="brief-template">Template</label><textarea id="brief-template" name="brief-template" rows="18">${esc(template)}</textarea>
      <small class="sub">Placeholders: ${data.placeholders.map((p) => esc(`{{${p}}}`)).join(", ")}</small>
      <div class="row"><button class="btn" data-brief="save" ${busy ? "disabled" : ""}>Save</button>${custom ? `<button class="btn" data-brief="reset" ${busy ? "disabled" : ""}>Reset to built-in</button>` : ""}</div>
      <h3>Preview</h3><p class="sub">Uses the unsaved template. Run-only sections use marked samples.</p><label>Linear issue identifier <input name="brief-identifier" value="${esc(identifier)}" placeholder="PAS-864"></label><div><button class="btn" data-brief="preview" ${busy ? "disabled" : ""}>Preview</button></div>
      ${preview ? `<p>Total: ${preview.total} characters</p><ul>${preview.sections.map((s) => `<li>${esc(s.name)}: ${s.characters} characters</li>`).join("")}</ul><pre>${esc(preview.text)}</pre>` : ""}</div></details>
      ${error ? `<p role="alert" class="err">${esc(error)}</p>` : message ? `<p role="status">${esc(message)}</p>` : ""}</div></section>`,
    );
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
  const run = async (action: string) => {
    if (!engine || busy) return;
    const started = generation;
    busy = true;
    error = "";
    message = "";
    paint();
    try {
      if (action === "load") {
        data = await request("/api/settings/brief");
        template = effective();
      } else if (action === "preview") {
        preview = await request("/api/settings/brief/preview", "POST", {
          template,
          identifier,
        });
      } else {
        data = await request("/api/settings/brief", "PUT", {
          template: action === "reset" ? null : template,
        });
        template = effective();
        preview = null;
        message =
          action === "reset"
            ? "Workspace template cleared. Using the built-in default."
            : "Template saved.";
      }
    } catch (e) {
      error = e instanceof Error ? e.message : "Could not load brief settings.";
    }
    if (started !== generation) return;
    busy = false;
    paint();
  };
  const input = (event: Event) => {
    const target = event.target as HTMLInputElement;
    if (target.name === "brief-template") template = target.value;
    if (target.name === "brief-identifier") identifier = target.value;
  };
  const click = (event: Event) => {
    const action = (event.target as Element).closest<HTMLElement>("[data-brief]")?.dataset.brief;
    if (action) void run(action);
  };
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("input", input);
      root?.removeEventListener("click", click);
      if (engine !== nextEngine) {
        generation++;
        data = null;
        busy = false;
      }
      root = next;
      engine = nextEngine;
      root.addEventListener("input", input);
      root.addEventListener("click", click);
      if (!engine) {
        error = "Connect to your Paws dashboard to manage brief settings.";
        paint();
      } else if (!data) void run("load");
      else paint();
    },
  };
}
