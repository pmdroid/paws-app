import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { FOLDER_PICKER_BUTTON, parseFolderList, type FolderList } from "./folder-picker";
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
  return `<section class="flex flex-col gap-3" aria-label="Folders on this computer"><h3>Folders on this computer</h3><p class="muted">Paws works on a copy of one branch. Only committed work is copied, and nothing is written to the folder.</p>${rows ? `<ul role="list" class="flex min-w-0 flex-col gap-3">${rows}</ul>` : ""}<div data-folder-picker>${FOLDER_PICKER_BUTTON}</div><div class="grid gap-2"><label class="grid gap-1">Or enter the path of a Git folder <input data-folder-path maxlength="4096" autocomplete="off" spellcheck="false" placeholder="/home/you/project"></label><label class="grid gap-1">Branch <input data-folder-branch maxlength="255" autocomplete="off" spellcheck="false" placeholder="The one that is checked out"></label><button class="btn" type="button" data-folder-action="add">Add folder</button></div></section>`;
}

type Refused = { ok: false; error: string };
type Answer = { ok: true; folder: LocalFolder | null } | Refused;

async function send(
  path: string,
  init: RequestInit,
): Promise<{ ok: true; body: unknown } | Refused> {
  try {
    const response = await fetch(path, {
      ...init,
      headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
    });
    const answer: unknown = await response.json().catch(() => null);
    if (response.ok) return { ok: true, body: answer };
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

async function change(path: string, init: RequestInit): Promise<Answer> {
  const answer = await send(path, init);
  return answer.ok ? { ok: true, folder: parseLocalFolders([answer.body])[0] ?? null } : answer;
}

/* Why: The path goes in the body, so it stands in no address that a proxy or a browser keeps. */
export async function listFolders(
  path: string | null,
): Promise<{ ok: true; list: FolderList } | Refused> {
  const answer = await send(`${LOCAL_FOLDERS_API_PATH}/browse`, {
    method: "POST",
    body: JSON.stringify({ path }),
  });
  if (!answer.ok) return answer;
  const list = parseFolderList(answer.body);
  return list
    ? { ok: true, list }
    : { ok: false, error: "Paws could not list the folders. Try again." };
}

type Profile = { agent: string; model: string | null };
export type Proposal = {
  head: string;
  implementer?: Profile;
  reviewer?: Profile;
  command?: string[];
};
export type ProjectPreview = {
  roles: {
    role: "implementer" | "reviewer";
    agent: string;
    model: string | null;
    provider: string | null;
  }[];
  checkIds: string[];
  patch?: string;
  approval?: string;
  setupBranch?: string;
  proposalUrl?: string;
  head: string;
  branch: string;
  config: string;
  checks: string;
  agents: string[];
};
export async function inspectLocalFolder(
  path: string,
  branch: string,
  proposal?: Proposal,
  approval?: string,
): Promise<{ ok: true; preview: ProjectPreview } | Refused> {
  const answer = await send(LOCAL_FOLDERS_API_PATH + "/inspect", {
    method: approval ? "PUT" : "POST",
    body: JSON.stringify({ path, branch: branch.trim() || null, proposal, approval }),
  });
  if (!answer.ok) return answer;
  return { ok: true, preview: answer.body as ProjectPreview };
}
export const addLocalFolder = (
  path: string,
  branch: string,
  expectedHead?: string,
): Promise<Answer> =>
  change(LOCAL_FOLDERS_API_PATH, {
    method: "POST",
    body: JSON.stringify({ path, branch: branch.trim() || null, expectedHead }),
  });

export const removeLocalFolder = (id: string): Promise<Answer> =>
  change(`${LOCAL_FOLDERS_API_PATH}/${encodeURIComponent(id)}`, { method: "DELETE" });

export async function inspectHostedProject(
  repository: string,
  proposal?: Proposal,
  approval?: string,
): Promise<{ ok: true; preview: ProjectPreview } | Refused> {
  const answer = await send("/api/workspaces/repository-setup", {
    method: "PATCH",
    body: JSON.stringify({ repository: repository.toLowerCase(), proposal, approval }),
  });
  if (!answer.ok) return answer;
  return { ok: true, preview: answer.body as ProjectPreview };
}
