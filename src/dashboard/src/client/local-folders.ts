import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";

export const LOCAL_FOLDERS_API_PATH = "/api/local-repositories";

export type LocalFolder = { id: string; name: string; branch: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function parseLocalFolders(value: unknown): LocalFolder[] {
  return (Array.isArray(value) ? value : []).flatMap((entry: unknown) => {
    if (!isRecord(entry)) return [];
    const { id, name, branch } = entry;
    return typeof id === "string" && typeof name === "string" && typeof branch === "string"
      ? [{ id, name, branch }]
      : [];
  });
}

/* Why: People see a folder's name. Only old work can name a folder that is no longer listed. */
export function repositoryLabel(
  repository: string | null,
  folders: readonly LocalFolder[] = [],
): string {
  if (!repository) return "Choose later";
  const folder = folders.find(({ id }) => id === repository);
  if (folder) return folder.name;
  return repository.startsWith("local:") ? "A folder that was removed" : repository;
}

export function renderLocalFolders(folders: readonly LocalFolder[]): string {
  const rows = folders
    .map(
      ({ id, name, branch }) =>
        `<li class="row" data-local-folder="${esc(id)}"><div class="flex min-w-0 flex-col gap-1"><strong>${esc(name)}</strong><p class="muted">Branch ${esc(branch)}</p></div><button type="button" class="btn sm" data-folder-action="remove" aria-label="Remove ${esc(name)}">Remove</button></li>`,
    )
    .join("");
  return `<section class="flex flex-col gap-3" aria-label="Folders on this computer"><h3>Folders on this computer</h3><p class="muted">Paws works on a copy of one branch. Only committed work is copied, and nothing is written to the folder.</p>${rows ? `<ul role="list" class="flex min-w-0 flex-col gap-3">${rows}</ul>` : ""}<div class="grid gap-2"><label class="grid gap-1">Folder with a Git repository <input data-folder-path maxlength="4096" autocomplete="off" spellcheck="false" placeholder="/home/you/project"></label><label class="grid gap-1">Branch <input data-folder-branch maxlength="255" autocomplete="off" spellcheck="false" placeholder="The one that is checked out"></label><button class="btn" type="button" data-folder-action="add">Add folder</button></div></section>`;
}

type Answer = { ok: true; folder: LocalFolder | null } | { ok: false; error: string };

async function send(path: string, init: RequestInit): Promise<Answer> {
  try {
    const response = await fetch(path, {
      ...init,
      headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
    });
    const answer: unknown = await response.json().catch(() => null);
    if (response.ok) return { ok: true, folder: parseLocalFolders([answer])[0] ?? null };
    const error = isRecord(answer) ? answer["error"] : null;
    return {
      ok: false,
      error: typeof error === "string" ? error : "Paws could not change its folders. Try again.",
    };
  } catch (error) {
    journalCaught(error, "local-folders.send", null);
    return { ok: false, error: "Could not reach Paws. Try again." };
  }
}

export const addLocalFolder = (path: string, branch: string): Promise<Answer> =>
  send(LOCAL_FOLDERS_API_PATH, {
    method: "POST",
    body: JSON.stringify({ path, branch: branch.trim() || null }),
  });

export const removeLocalFolder = (id: string): Promise<Answer> =>
  send(`${LOCAL_FOLDERS_API_PATH}/${encodeURIComponent(id)}`, { method: "DELETE" });
