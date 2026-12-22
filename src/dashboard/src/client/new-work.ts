import { journalCaught } from "../journal";
import { clearAllTextDrafts, readTextDraft, writeTextDraft, type DraftTarget } from "./draft-store";
import { renderMarkup } from "./theme";
import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import { settingsRow } from "./ui/design-markup";
import { fileSize } from "./work-files";
import { NEW_WORK_PANEL, renderWorkPanel } from "./work-panel";
import { closeWorkPanel, focusOnOpen, offerWorkPanel, showPanelError } from "./work-panel-control";

export const NEW_WORK_API_PATH = "/api/work";

export type NewWorkOptions = { repositories: string[]; modes: string[] };

export type NewWorkFields = {
  title: string;
  brief: string;
  acceptanceCriteria: string;
  repository: string;
  mode: string;
  /** Files to attach to the work. They are sent with the form and kept before it starts. */
  files?: readonly File[];
};

const MODE_LABELS: Record<string, string> = {
  code: "Change code and open a pull request",
  answer: "Answer a question",
  artifact: "Make a file",
  plan: "Write a plan",
};

type NewWorkDraft = Omit<NewWorkFields, "files">;

function newWorkDraftTarget(): DraftTarget {
  return { form: "new-work", targetId: "" };
}

function defaultNewWorkMode(options: NewWorkOptions): string {
  return options.modes.includes("code") ? "code" : (options.modes[0] ?? "code");
}

function isNewWorkDraftEmpty(draft: NewWorkDraft, options: NewWorkOptions): boolean {
  return (
    draft.title === "" &&
    draft.brief === "" &&
    draft.acceptanceCriteria === "" &&
    draft.repository === "" &&
    draft.mode === defaultNewWorkMode(options)
  );
}

function readNewWorkDraft(options: NewWorkOptions): NewWorkDraft | null {
  const raw = readTextDraft(newWorkDraftTarget());
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const text = (name: string) => (typeof record[name] === "string" ? record[name] : "");
    const repository = text("repository");
    const mode = text("mode");
    const draft: NewWorkDraft = {
      title: text("title"),
      brief: text("brief"),
      acceptanceCriteria: text("acceptanceCriteria"),
      repository: options.repositories.includes(repository) ? repository : "",
      mode: options.modes.includes(mode) ? mode : defaultNewWorkMode(options),
    };
    return isNewWorkDraftEmpty(draft, options) ? null : draft;
  } catch {
    return null;
  }
}

function writeNewWorkDraft(draft: NewWorkDraft, options: NewWorkOptions): void {
  if (isNewWorkDraftEmpty(draft, options)) {
    writeTextDraft(newWorkDraftTarget(), null);
    return;
  }
  writeTextDraft(
    newWorkDraftTarget(),
    JSON.stringify({
      title: draft.title,
      brief: draft.brief,
      acceptanceCriteria: draft.acceptanceCriteria,
      repository: draft.repository,
      mode: draft.mode,
    }),
  );
}

/** The form's options, or null when the person may not start work. */
export function parseNewWorkOptions(body: unknown): NewWorkOptions | null {
  if (typeof body !== "object" || body === null) return null;
  const value = body as Record<string, unknown>;
  if (value["canStart"] !== true) return null;
  const strings = (entry: unknown): string[] =>
    Array.isArray(entry) ? entry.filter((item): item is string => typeof item === "string") : [];
  const modes = strings(value["modes"]);
  return { repositories: strings(value["repositories"]), modes: modes.length ? modes : ["code"] };
}

export function renderNewWork(options: NewWorkOptions, draft: NewWorkDraft | null = null): string {
  const repositories = options.repositories
    .map((repository) => `<option value="${esc(repository)}">${esc(repository)}</option>`)
    .join("");
  const modes = options.modes
    .map(
      (mode) =>
        `<option value="${esc(mode)}"${mode === (draft?.mode ?? "code") ? " selected" : ""}>${esc(MODE_LABELS[mode] ?? mode)}</option>`,
    )
    .join("");
  const only = options.repositories.length === 1;
  const repositoryOptions = draft
    ? `<option value=""${draft.repository === "" ? " selected" : ""}>Choose later</option>${options.repositories
        .map(
          (repository) =>
            `<option value="${esc(repository)}"${repository === draft.repository ? " selected" : ""}>${esc(repository)}</option>`,
        )
        .join("")}`
    : `<option value=""${only ? "" : " selected"}>Choose later</option>${only ? repositories.replace("<option ", "<option selected ") : repositories}`;
  const row = (label: string, name: string, hint: string, control: string) =>
    settingsRow({ label, controlId: `new-work-${name}`, ...(hint ? { hint } : {}) }, control);
  const field = (name: string, hint = true) =>
    `id="new-work-${name}" name="${name}"${hint ? ` aria-describedby="new-work-${name}-hint"` : ""}`;
  const titleValue = draft?.title ? ` value="${esc(draft.title)}"` : "";
  return renderWorkPanel({
    id: NEW_WORK_PANEL,
    title: "New work",
    submit: "Start work",
    actions: `<button type="button" class="btn" data-new-work-discard${draft ? "" : " hidden"}>Discard draft</button>`,
    rows: [
      row(
        "Title",
        "title",
        "",
        `<input ${field("title", false)}${titleValue} required maxlength="200" autocomplete="off" />`,
      ),
      row(
        "Brief",
        "brief",
        "What Paws should do, and why.",
        `<textarea ${field("brief")} required maxlength="16384" rows="5">${esc(draft?.brief ?? "")}</textarea>`,
      ),
      row(
        "Acceptance criteria",
        "acceptanceCriteria",
        "Optional. What has to be true when the work is done.",
        `<textarea ${field("acceptanceCriteria")} maxlength="16384" rows="3">${esc(draft?.acceptanceCriteria ?? "")}</textarea>`,
      ),
      row(
        "Repository",
        "repository",
        "Leave it on Choose later and Paws asks which one to use.",
        `<select ${field("repository")}>${repositoryOptions}</select>`,
      ),
      row("Mode", "mode", "", `<select ${field("mode", false)}>${modes}</select>`),
      row(
        "Files",
        "file",
        NEW_WORK_FILES_HINT,
        `<input type="file" ${field("file")} multiple /><ul class="work-panel-files" role="list" data-new-work-files></ul>`,
      ),
    ].join(""),
  });
}

export function renderChosenFiles(files: readonly Pick<File, "name" | "size">[]): string {
  return files
    .map(
      (file) => `<li><span>${esc(file.name)}</span><small>${esc(fileSize(file.size))}</small></li>`,
    )
    .join("");
}

/** What the New work form says about the files it takes. */
const NEW_WORK_FILES_HINT =
  "Optional. The agent can read them. Up to 10 files, 10 MiB each and 15 MiB in all: pictures, MP4 and WebM videos, PDF, and text such as Markdown, CSV and JSON.";

/** The request body for one submit. The client token makes a repeated submit start one item. */
export function newWorkBody(fields: NewWorkFields, clientToken: string) {
  return {
    clientToken,
    title: fields.title,
    brief: fields.brief,
    acceptanceCriteria: fields.acceptanceCriteria.trim() ? fields.acceptanceCriteria : null,
    repository: fields.repository || null,
    mode: fields.mode || "code",
  };
}

export type NewWorkSubmit = (
  fields: NewWorkFields,
) => Promise<{ ok: true; key: string } | { ok: false; error: string }>;

/**
 * Sends the form. One client token is kept until a submit succeeds, so a double click or a retry
 * after a lost answer starts the same item.
 */
export type NewWorkSend = (path: string, init: RequestInit) => Promise<Response>;

export function createNewWorkSubmit(
  send: NewWorkSend,
  csrf: () => string,
  token: () => string,
): NewWorkSubmit {
  let clientToken: string | null = null;
  let pending: ReturnType<NewWorkSubmit> | null = null;
  return (fields) => {
    if (pending) return pending;
    clientToken ??= token();
    const body = newWorkBody(fields, clientToken);
    pending = (async () => {
      try {
        const response = await send(
          NEW_WORK_API_PATH,
          newWorkRequest(body, fields.files ?? [], csrf()),
        );
        const answer: unknown = await response.json().catch(() => null);
        const record =
          typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : {};
        if (!response.ok) {
          if (response.status === 401) clearAllTextDrafts();
          return {
            ok: false as const,
            error:
              typeof record["error"] === "string" ? record["error"] : "The work could not start.",
          };
        }
        if (typeof record["key"] !== "string")
          return { ok: false as const, error: "Paws returned no work item." };
        clientToken = null;
        return { ok: true as const, key: record["key"] };
      } catch (error) {
        journalCaught(error, "new-work.submit.fetch", null);
        return { ok: false as const, error: "Could not reach Paws. Try again." };
      } finally {
        pending = null;
      }
    })();
    return pending;
  };
}

/**
 * The submit request: JSON, or with files a multipart form whose `work` field holds the same JSON.
 * The browser sets the multipart boundary, so the form sets no content type.
 */
function newWorkRequest(
  body: ReturnType<typeof newWorkBody>,
  files: readonly File[],
  csrf: string,
): RequestInit {
  if (files.length === 0)
    return {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paws-csrf": csrf },
      body: JSON.stringify(body),
    };
  const form = new FormData();
  form.set("work", JSON.stringify(body));
  for (const file of files) form.append("file", file, file.name);
  return { method: "POST", headers: { "x-paws-csrf": csrf }, body: form };
}

/** The New work form, opened from the Issues toolbar by members who may start work. */
export function createNewWork(open: (key: string) => Promise<void>) {
  let root: HTMLElement | null = null;
  let checked = false;
  let options: NewWorkOptions | null = null;
  let local = false;
  let visible = true;
  const submit = createNewWorkSubmit(
    (path, init) => fetch(path, init),
    () => readCsrfToken(document),
    () => crypto.randomUUID(),
  );
  return {
    mount(element: HTMLElement, engineUrl: string | null, source: string | undefined, show = true) {
      const fresh = root !== element;
      root = element;
      visible = show;
      local =
        engineUrl !== null && new URL(engineUrl).origin === location.origin && source === "live";
      element.hidden = !local || options === null || !visible;
      if (fresh && options !== null) attach(element, options);
      offer();
      if (!local || checked) return;
      checked = true;
      void fetch(NEW_WORK_API_PATH, { cache: "no-store", headers: { Accept: "application/json" } })
        .then(async (response) => {
          if (response.status === 401) clearAllTextDrafts();
          return response.ok ? (response.json() as Promise<unknown>) : null;
        })
        .then((body) => {
          options = parseNewWorkOptions(body);
          if (!root || options === null) return;
          attach(root, options);
          root.hidden = !local || !visible;
          offer();
        })
        .catch((caughtError1) => {
          journalCaught(caughtError1, "new-work.mount.then", null);
          return undefined;
        });
    },
  };

  function offer(): void {
    offerWorkPanel(NEW_WORK_PANEL, local && visible && options !== null);
  }

  function attach(element: HTMLElement, shown: NewWorkOptions): void {
    renderMarkup(element, renderNewWork(shown, readNewWorkDraft(shown)));
    focusOnOpen(element);
    const form = element.querySelector<HTMLFormElement>("form");
    const discard = element.querySelector<HTMLButtonElement>("[data-new-work-discard]");
    const saveDraft = () => {
      if (!form) return;
      const data = new FormData(form);
      const text = (name: string) => {
        const value = data.get(name);
        return typeof value === "string" ? value : "";
      };
      const draft: NewWorkDraft = {
        title: text("title"),
        brief: text("brief"),
        acceptanceCriteria: text("acceptanceCriteria"),
        repository: text("repository"),
        mode: text("mode") || defaultNewWorkMode(shown),
      };
      writeNewWorkDraft(draft, shown);
      if (discard) discard.hidden = isNewWorkDraftEmpty(draft, shown);
    };
    form?.addEventListener("input", saveDraft, true);
    form?.addEventListener("change", saveDraft, true);
    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      void send();
    });
    form
      ?.querySelector<HTMLInputElement>('input[type="file"]')
      ?.addEventListener("change", (event) =>
        showFiles([...((event.currentTarget as HTMLInputElement).files ?? [])]),
      );
    discard?.addEventListener("click", () => {
      writeTextDraft(newWorkDraftTarget(), null);
      if (form) clearForm(form, shown);
      showFiles([]);
      showPanelError(element, null);
      if (discard) discard.hidden = true;
      form?.querySelector<HTMLElement>("[name]")?.focus();
    });
  }

  function showFiles(files: readonly File[]): void {
    const list = root?.querySelector("[data-new-work-files]");
    if (list) list.innerHTML = renderChosenFiles(files);
  }

  function clearForm(form: HTMLFormElement, shownOptions: NewWorkOptions): void {
    for (const name of ["title", "brief", "acceptanceCriteria"])
      form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)!.value = "";
    form.querySelector<HTMLSelectElement>('[name="repository"]')!.value = "";
    form.querySelector<HTMLSelectElement>('[name="mode"]')!.value =
      defaultNewWorkMode(shownOptions);
    const file = form.querySelector<HTMLInputElement>('input[type="file"]');
    if (file) file.value = "";
  }

  async function send(): Promise<void> {
    const element = root;
    const form = element?.querySelector<HTMLFormElement>("form");
    const button = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (!element || !form || !button || button.disabled) return;
    const data = new FormData(form);
    const text = (name: string) => {
      const value = data.get(name);
      return typeof value === "string" ? value : "";
    };
    button.disabled = true;
    button.textContent = "Starting…";
    showPanelError(element, null);
    const draft: NewWorkDraft = {
      title: text("title"),
      brief: text("brief"),
      acceptanceCriteria: text("acceptanceCriteria"),
      repository: text("repository"),
      mode: text("mode") || (options ? defaultNewWorkMode(options) : "code"),
    };
    if (options) writeNewWorkDraft(draft, options);
    const result = await submit({
      ...draft,
      files: data
        .getAll("file")
        .filter((value): value is File => typeof value !== "string" && value.size > 0),
    });
    button.disabled = false;
    button.textContent = "Start work";
    if (!result.ok) {
      showPanelError(element, result.error);
      return;
    }
    writeTextDraft(newWorkDraftTarget(), null);
    if (options) clearForm(form, options);
    showFiles([]);
    const discard = element.querySelector<HTMLButtonElement>("[data-new-work-discard]");
    if (discard) discard.hidden = true;
    closeWorkPanel(NEW_WORK_PANEL);
    await open(result.key);
  }
}
