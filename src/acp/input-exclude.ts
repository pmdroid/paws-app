import { journalCaught } from "../journal";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { git } from "./git";

/** Paws' folder for Linear attachments in a task worktree. It is never committed. */
export const LINEAR_INPUT_DIRECTORY = ".paws-linear-inputs";

export const LINEAR_INPUT_REFUSAL = `${LINEAR_INPUT_DIRECTORY}/ is Paws' attachment folder and can't be committed`;

/** The refusal when a candidate's changed paths include the attachment folder, else null. */
export function linearInputRefusal(changed: readonly string[]): string | null {
  return changed.some((path) => path.startsWith(`${LINEAR_INPUT_DIRECTORY}/`))
    ? `${LINEAR_INPUT_REFUSAL}. Remove everything under ${LINEAR_INPUT_DIRECTORY}/ from your commits (keep the files on disk if you need them), then run the checks again.`
    : null;
}

/** Adds `/<name>/` to the worktree's `info/exclude`. A folder without Git metadata is left alone. */
export async function excludeInputs(workspace: string, name: string): Promise<void> {
  let info;
  try {
    info = await lstat(join(workspace, ".git"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      journalCaught(error, "input-files.excludeInputs.lstat", null, "optional file may be absent");
      return;
    }
    throw error;
  }
  if (!info.isFile() && !info.isDirectory())
    throw new Error("Linear input workspace Git metadata is invalid");
  const exclude = (
    await git([
      "-C",
      workspace,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "info/exclude",
    ])
  ).trim();
  await mkdir(dirname(exclude), { recursive: true });
  const file = await open(
    exclude,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (!(await file.stat()).isFile()) throw new Error("Linear input Git exclusion is invalid");
    const current = await file.readFile("utf8");
    const rule = `/${name}/`;
    if (!current.split("\n").includes(rule))
      await file.writeFile(`${current.endsWith("\n") ? "" : "\n"}${rule}\n`);
  } finally {
    await file.close();
  }
}
