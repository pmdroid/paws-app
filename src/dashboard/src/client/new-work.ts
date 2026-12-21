import { journalCaught } from "../journal";
import { renderMarkup } from "./theme";
import { esc } from "./format";
import { readCsrfToken } from "./csrf";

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

export function renderNewWork(options: NewWorkOptions): string {
  const repositories = options.repositories
    .map((repository) => `<option value="${esc(repository)}">${esc(repository)}</option>`)
    .join("");
  const modes = options.modes
    .map(
      (mode) =>
        `<option value="${esc(mode)}"${mode === "code" ? " selected" : ""}>${esc(MODE_LABELS[mode] ?? mode)}</option>`,
    )
    .join("");
  const only = options.repositories.length === 1;
  return `<details class="new-work"><summary>New work</summary>
    <form data-new-work>
    <label class="field"><span>Title</span><input name="title" required maxlength="200" autocomplete="off" /></label>
    <label class="field"><span>Brief</span><textarea name="brief" required maxlength="16384" rows="5" placeholder="What should Paws do, and why?"></textarea></label>
    <label class="field"><span>Acceptance criteria (optional)</span><textarea name="acceptanceCriteria" maxlength="16384" rows="3"></textarea></label>
    <label class="field"><span>Repository</span><select name="repository" aria-describedby="new-work-repository-hint"><option value=""${only ? "" : " selected"}>Choose later</option>${only ? repositories.replace("<option ", "<option selected ") : repositories}</select></label>
    <p class="muted" id="new-work-repository-hint">Leave it on Choose later and Paws asks which repository to use.</p>
    <label class="field"><span>Mode</span><select name="mode">${modes}</select></label>
    <label class="field"><span>Files (optional)</span><input type="file" name="file" multiple aria-describedby="new-work-files-hint" /></label>
    <p class="muted" id="new-work-files-hint">${esc(NEW_WORK_FILES_HINT)}</p>
    <button type="submit" class="btn primary">Start work</button></form>
    <p data-new-work-status role="status" aria-live="polite"></p></details>`;
}

/** What the New work form says about the files it takes. */
const NEW_WORK_FILES_HINT =
  "Up to 10 files, 10 MiB each and 15 MiB in all: text, Markdown, CSV, JSON, PDF, images and Office files. The agent can read them.";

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
        if (!response.ok)
          return {
            ok: false as const,
            error:
              typeof record["error"] === "string" ? record["error"] : "The work could not start.",
          };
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

/** The New work control beside Start Linear session, for members who may start work. */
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
      if (!local || checked) return;
      checked = true;
      void fetch(NEW_WORK_API_PATH, { cache: "no-store", headers: { Accept: "application/json" } })
        .then(async (response) => (response.ok ? (response.json() as Promise<unknown>) : null))
        .then((body) => {
          options = parseNewWorkOptions(body);
          if (!root || options === null) return;
          attach(root, options);
          root.hidden = !local || !visible;
        })
        .catch((caughtError1) => {
          journalCaught(caughtError1, "new-work.mount.then", null);
          return undefined;
        });
    },
  };

  function attach(element: HTMLElement, shown: NewWorkOptions): void {
    renderMarkup(element, renderNewWork(shown));
    element.querySelector("form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      void send();
    });
  }

  async function send(): Promise<void> {
    const form = root?.querySelector<HTMLFormElement>("form[data-new-work]");
    const button = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    const status = root?.querySelector<HTMLElement>("[data-new-work-status]");
    if (!form || !button || !status || button.disabled) return;
    const data = new FormData(form);
    const text = (name: string) => {
      const value = data.get(name);
      return typeof value === "string" ? value : "";
    };
    button.disabled = true;
    button.textContent = "Starting…";
    status.textContent = "";
    const result = await submit({
      title: text("title"),
      brief: text("brief"),
      acceptanceCriteria: text("acceptanceCriteria"),
      repository: text("repository"),
      mode: text("mode"),
      files: data
        .getAll("file")
        .filter((value): value is File => typeof value !== "string" && value.size > 0),
    });
    button.disabled = false;
    button.textContent = "Start work";
    if (!result.ok) {
      status.textContent = result.error;
      return;
    }
    form.reset();
    form.closest("details")?.removeAttribute("open");
    await open(result.key);
  }
}
