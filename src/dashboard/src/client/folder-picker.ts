import { Folder, FolderGit2 } from "lucide-react";
import { esc } from "./format";
import { issueIcon } from "./issue-icons";

export type PickerFolder = {
  name: string;
  path: string;
  open: boolean;
  git: boolean;
  refusal: string | null;
  added: boolean;
};

export type FolderList = {
  folder: PickerFolder;
  parent: string | null;
  folders: PickerFolder[];
  more: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseFolder(value: unknown): PickerFolder[] {
  if (!isRecord(value)) return [];
  const { name, path, refusal } = value;
  return typeof name === "string" && typeof path === "string"
    ? [
        {
          name,
          path,
          open: value["open"] === true,
          git: value["git"] === true,
          refusal: typeof refusal === "string" ? refusal : null,
          added: value["added"] === true,
        },
      ]
    : [];
}

export function parseFolderList(value: unknown): FolderList | null {
  if (!isRecord(value)) return null;
  const { folder, parent, folders, more } = value;
  const [at] = parseFolder(folder);
  if (!at || !Array.isArray(folders)) return null;
  return {
    folder: at,
    parent: typeof parent === "string" ? parent : null,
    folders: folders.flatMap(parseFolder),
    more: more === true,
  };
}

const action = (name: string, { path }: { path: string }) =>
  `type="button" data-folder-action="${name}" data-folder-at="${esc(path)}"`;

/* Why: Words say what a folder is, so nobody has to know the icons or see the colors. */
function choice(folder: PickerFolder): string {
  if (!folder.git) return "";
  const add = folder.added
    ? '<span class="muted">Added</span>'
    : folder.refusal
      ? '<span class="muted">Can\'t be used</span>'
      : `<button class="btn sm" ${action("pick", folder)} aria-label="Use ${esc(folder.name)}">Use</button>`;
  return `<span class="tag">Git folder</span>${add}`;
}

const reason = ({ refusal, added }: PickerFolder) =>
  refusal && !added ? `<p class="folder-picker-reason">${esc(refusal)}</p>` : "";

function row(folder: PickerFolder): string {
  const label = `${issueIcon(folder.git ? FolderGit2 : Folder)}<span>${esc(folder.name)}</span>`;
  const name = folder.open
    ? `<button class="folder-picker-name" ${action("open", folder)} aria-label="Open ${esc(folder.name)}">${label}</button>`
    : `<span class="folder-picker-name">${label}</span>`;
  return `<li data-folder-row="${folder.git ? "git" : "plain"}"><div class="folder-picker-line">${name}${choice(folder)}</div>${reason(folder)}</li>`;
}

export const FOLDER_PICKER_BUTTON =
  '<button class="btn" type="button" data-folder-action="browse">Choose a folder</button>';

export function renderFolderPicker({ folder, parent, folders, more }: FolderList): string {
  const up =
    parent === null
      ? ""
      : `<button class="btn sm" ${action("open", { path: parent })} aria-label="Up to the folder above">Up</button>`;
  const rows = folders.length
    ? `<ul role="list">${folders.map(row).join("")}</ul>`
    : '<p class="folder-picker-note">No folders to show here.</p>';
  const rest = more
    ? '<p class="folder-picker-note">There are more folders here. Enter the path of one that is missing below.</p>'
    : "";
  return `<div class="folder-picker" role="group" aria-label="Choose a folder"><div class="folder-picker-head">${up}<p class="mono" tabindex="-1" data-folder-here>${esc(folder.path)}</p>${choice(folder)}<button class="btn sm" type="button" data-folder-action="close">Close</button></div>${reason(folder)}<div class="folder-picker-list">${rows}${rest}</div></div>`;
}
