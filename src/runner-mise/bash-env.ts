import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { delimiter, dirname, join, relative } from "node:path";
import { journalCaught } from "../journal";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Writes the turn's BASH_ENV file at `path`, inside the turn's temp folder under `root`.
 * Non-interactive bash reads it last, after /etc/profile and ~/.bash_profile, ~/.bash_login or
 * ~/.profile in `bash -lc`, so the pinned runtime bin folders come first again even where
 * /etc/profile resets PATH. Returns false, leaving shells as they were, when there are no pins,
 * a folder between `root` and the file is a symlink, or the write fails.
 */
export function writeRuntimeBashEnv(
  root: string,
  path: string,
  binPaths: readonly string[],
): boolean {
  if (!binPaths.length) return false;
  const pinned = quote(binPaths.join(delimiter));
  const content = `# Written by the Paws runner for this turn: the pinned runtime bin folders go first.
case ":$PATH:" in ${quote(`:${binPaths.join(delimiter)}:`)}*) ;; *) PATH=${pinned}"\${PATH:+:$PATH}"; export PATH ;; esac
`;
  try {
    const folder = dirname(path);
    if (fs.realpathSync(folder) !== join(fs.realpathSync(root), relative(root, folder)))
      return false;
    // The agent can write the folder: stage a fresh file and rename it over the destination,
    // so a symlink planted there is replaced, never followed.
    const staged = `${path}.paws-${randomBytes(6).toString("hex")}`;
    fs.writeFileSync(staged, content, { flag: "wx", mode: 0o600 });
    fs.renameSync(staged, path);
    return true;
  } catch (error) {
    journalCaught(error, "bash-env.write", null, "shells keep the PATH /etc/profile sets");
    return false;
  }
}
