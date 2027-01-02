import type { IssueDetailResponse } from "../contract";
import { Paperclip } from "lucide-react";
import { issueIcon } from "./issue-icons";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { renderMarkup } from "./theme";

export const WORK_FILES_API_PATH = "/api/work/files";

export type WorkFileEntry = {
  id: string;
  filename: string;
  mediaType: string;
  sizeBytes: number;
  addedByName: string | null;
  createdAt: number;
  url: string;
};

export type WorkFiles = {
  canAdd: boolean;
  reason: string | null;
  limits: { maxFileBytes: number; maxFiles: number; maxBytes: number; types: string };
  inputs: WorkFileEntry[];
  outputs: WorkFileEntry[];
};

const timestamp = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

export function parseWorkFiles(body: unknown): WorkFiles | null {
  if (typeof body !== "object" || body === null) return null;
  const value = body as Record<string, unknown>;
  const limits = value["limits"] as Record<string, unknown> | undefined;
  if (typeof limits !== "object" || limits === null) return null;
  const number = (entry: unknown) => (typeof entry === "number" ? entry : 0);
  const files = (entry: unknown): WorkFileEntry[] =>
    Array.isArray(entry)
      ? entry.flatMap((file: unknown) => {
          if (typeof file !== "object" || file === null) return [];
          const row = file as Record<string, unknown>;
          if (typeof row["id"] !== "string" || typeof row["filename"] !== "string") return [];
          if (typeof row["url"] !== "string" || !row["url"].startsWith(`${WORK_FILES_API_PATH}/`))
            return [];
          return [
            {
              id: row["id"],
              filename: row["filename"],
              mediaType: typeof row["mediaType"] === "string" ? row["mediaType"] : "",
              sizeBytes: number(row["sizeBytes"]),
              addedByName: typeof row["addedByName"] === "string" ? row["addedByName"] : null,
              createdAt: number(row["createdAt"]),
              url: row["url"],
            },
          ];
        })
      : [];
  return {
    canAdd: value["canAdd"] === true,
    reason: typeof value["reason"] === "string" ? value["reason"] : null,
    limits: {
      maxFileBytes: number(limits["maxFileBytes"]),
      maxFiles: number(limits["maxFiles"]),
      maxBytes: number(limits["maxBytes"]),
      types: typeof limits["types"] === "string" ? limits["types"] : "",
    },
    inputs: files(value["inputs"]),
    outputs: files(value["outputs"]),
  };
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const mib = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MiB`;

function fileLine(file: WorkFileEntry, who: string): string {
  const when = file.createdAt ? ` · ${timestamp.format(new Date(file.createdAt))}` : "";
  return `<li><a href="${esc(file.url)}" download="${esc(file.filename)}">${esc(file.filename)}</a> <span class="issue-meta">${esc(fileSize(file.sizeBytes))} · ${esc(who)}${esc(when)}</span></li>`;
}

// Why: A Paws session can still belong to an issue tracked elsewhere.
export function standaloneWork({
  issue,
  session,
}: Pick<IssueDetailResponse, "issue" | "session">): boolean {
  return session?.pawsOnly === true && !session.tracker && !issue.source && !issue.origin;
}

export function renderWorkFiles(files: WorkFiles, standalone: boolean): string {
  const { limits } = files;
  const inputs = files.inputs.length
    ? `<ul role="list" data-work-files-inputs>${files.inputs.map((file) => fileLine(file, file.addedByName ? `added by ${file.addedByName}` : "attached")).join("")}</ul>`
    : "";
  const outputs = files.outputs.length
    ? `<ul role="list" data-work-files-outputs>${files.outputs.map((file) => fileLine(file, "made by the agent")).join("")}</ul>`
    : "";
  const add = !standalone
    ? ""
    : files.canAdd
      ? `<form data-work-files-add>
        <label class="btn compact">${issueIcon(Paperclip)}Choose files<input type="file" name="file" multiple required aria-describedby="work-files-hint" /></label>
        <span class="issue-meta" data-chosen-files></span>
        <button type="submit" class="btn compact" hidden>Attach</button>
      </form>
      <details class="issue-meta"><summary>File types and limits</summary><p id="work-files-hint">Up to ${limits.maxFiles} files, ${esc(mib(limits.maxFileBytes))} each and ${esc(mib(limits.maxBytes))} in all: ${esc(limits.types)}. The agent reads them on its next turn.</p></details>`
      : files.reason
        ? `<p class="issue-meta" data-work-files-reason>${esc(files.reason)}</p>`
        : "";
  if (!add && !inputs && !outputs) return "";
  return `<section class="issue-line-section" aria-labelledby="issue-files-heading" data-work-files>
    <h2 id="issue-files-heading">Files</h2>
    ${add ? `<div class="issue-attach">${add}</div>` : ""}
    ${inputs ? `<h3 class="issue-meta">Attached</h3>${inputs}` : ""}
    ${outputs ? `<h3 class="issue-meta">Made by the agent</h3>${outputs}` : ""}
    <p data-work-files-status role="status" aria-live="polite"></p>
  </section>`;
}

export type WorkFilesSend = (path: string, init: RequestInit) => Promise<Response>;

export async function sendWorkFiles(
  send: WorkFilesSend,
  csrf: string,
  itemId: string,
  files: readonly File[],
): Promise<{ ok: true; files: WorkFiles } | { ok: false; error: string }> {
  const form = new FormData();
  for (const file of files) form.append("file", file, file.name);
  try {
    const response = await send(`${WORK_FILES_API_PATH}?${new URLSearchParams({ item: itemId })}`, {
      method: "POST",
      headers: { "x-paws-csrf": csrf },
      body: form,
    });
    const answer: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error =
        typeof answer === "object" && answer !== null
          ? (answer as Record<string, unknown>)["error"]
          : null;
      return {
        ok: false,
        error: typeof error === "string" ? error : "The files were not attached.",
      };
    }
    const parsed = parseWorkFiles(answer);
    return parsed ? { ok: true, files: parsed } : { ok: false, error: "Paws returned no files." };
  } catch (error) {
    journalCaught(error, "work-files.send", itemId);
    return { ok: false, error: "Could not reach Paws. Try again." };
  }
}

/* Invariant: How long a shown list counts as fresh before the page asks again on its next paint. */
const FRESH_MS = 15_000;

export function createWorkFiles() {
  let item: string | null = null;
  let root: HTMLElement | null = null;
  let shown: WorkFiles | null = null;
  let standalone = false;
  let loadedAt = 0;
  let request: AbortController | undefined;
  let status = "";
  /* Why: The list last drawn, so a repaint of the page keeps a file a person already chose. */
  let drawn: { files: WorkFiles; into: HTMLElement } | null = null;

  function paint(): void {
    if (!root) return;
    root.hidden = shown === null;
    if (shown === null) return;
    if (drawn?.files === shown) {
      if (drawn.into.parentElement !== root) root.replaceChildren(drawn.into);
      return;
    }
    const html = renderWorkFiles(shown, standalone);
    if (!html) {
      const panel = root.closest(".issue-artifacts");
      root.hidden = !panel || !!panel.querySelector("#evidence-gallery");
      root.replaceChildren();
      if (!root.hidden) renderMarkup(root, '<p class="issue-meta">No artifacts yet.</p>');
      return;
    }
    const into = document.createElement("div");
    drawn = { files: shown, into };
    root.replaceChildren(into);
    renderMarkup(into, html);
    const line = root.querySelector<HTMLElement>("[data-work-files-status]");
    if (line) line.textContent = status;
    const form = root.querySelector<HTMLFormElement>("form[data-work-files-add]");
    const picker = form?.querySelector<HTMLInputElement>('input[type="file"]');
    const chosen = form?.querySelector<HTMLElement>("[data-chosen-files]");
    const submit = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (picker && chosen && submit)
      picker.addEventListener("change", () => {
        chosen.textContent = Array.from(picker.files ?? [], (file) => file.name).join(", ");
        submit.hidden = !picker.files?.length;
        if (line) line.textContent = "";
      });
    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      void attach(event.currentTarget as HTMLFormElement);
    });
  }

  function load(itemId: string): void {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    loadedAt = Date.now();
    void fetch(`${WORK_FILES_API_PATH}?${new URLSearchParams({ item: itemId })}`, {
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal,
    })
      .then(async (response) => (response.ok ? (response.json() as Promise<unknown>) : null))
      .then((body) => {
        if (signal.aborted || item !== itemId) return;
        shown = parseWorkFiles(body);
        paint();
      })
      .catch((cause: unknown) => {
        if (!signal.aborted) journalCaught(cause, "work-files.load", itemId);
      });
  }

  async function attach(form: HTMLFormElement): Promise<void> {
    const itemId = item;
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (!standalone || !itemId || !button || button.disabled) return;
    const files = new FormData(form)
      .getAll("file")
      .filter((value): value is File => typeof value !== "string" && value.size > 0);
    if (files.length === 0) return;
    button.disabled = true;
    button.textContent = "Attaching…";
    const result = await sendWorkFiles(
      (path, init) => fetch(path, init),
      readCsrfToken(document),
      itemId,
      files,
    );
    if (item !== itemId) return;
    if (result.ok) {
      request?.abort();
      shown = result.files;
      loadedAt = Date.now();
      status = files.length === 1 ? "Attached 1 file." : `Attached ${files.length} files.`;
    } else status = result.error;
    button.disabled = false;
    button.textContent = "Attach";
    paint();
    const line = root?.querySelector<HTMLElement>("[data-work-files-status]");
    if (line) line.textContent = status;
  }

  return {
    // Why: Keep the native file picker outside the page React root while it unmounts.
    detach(): void {
      drawn?.into.remove();
    },
    mount(element: HTMLElement | null, detail: IssueDetailResponse | null): void {
      root = element;
      const itemId = detail?.costItemId ?? null;
      const native = detail !== null && standaloneWork(detail);
      if (itemId !== item || native !== standalone) {
        standalone = native;
        request?.abort();
        item = itemId;
        shown = null;
        drawn = null;
        loadedAt = 0;
        status = "";
        if (itemId !== null && element !== null) load(itemId);
      } else if (
        itemId !== null &&
        element !== null &&
        !drawn?.into.querySelector<HTMLInputElement>('input[type="file"]')?.files?.length &&
        Date.now() - loadedAt > FRESH_MS
      )
        load(itemId);
      paint();
    },
  };
}
