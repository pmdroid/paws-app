import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { delimiter, join, relative } from "node:path";
import { journalCaught } from "../journal";

const RUNTIME_PATH_FILE = ".paws-runtime-path";

// Without a runtime path file this does what bash does when there is no ~/.bash_profile.
const PROFILE = `# Written by the Paws runner. It puts the turn's pinned runtime bin folders first again
# after /etc/profile, then reads ~/.bash_login or ~/.profile as bash would without this file.
if [ -n "\${TMPDIR:-}" ] && [ -f "$TMPDIR/${RUNTIME_PATH_FILE}" ] && [ -r "$TMPDIR/${RUNTIME_PATH_FILE}" ]; then
  IFS= read -r paws_runtime_path < "$TMPDIR/${RUNTIME_PATH_FILE}" || true
  if [ -n "$paws_runtime_path" ]; then PATH="$paws_runtime_path\${PATH:+:$PATH}"; export PATH; fi
  unset paws_runtime_path
fi
if [ -f "$HOME/.bash_login" ]; then . "$HOME/.bash_login"
elif [ -f "$HOME/.profile" ]; then . "$HOME/.profile"; fi
`;

// The agent can write both folders: create a fresh file and rename it over the destination,
// so a symlink planted there is replaced, never followed.
function replaceFile(path: string, content: string, mode: number): number {
  const staged = `${path}.paws-${randomBytes(6).toString("hex")}`;
  const fd = fs.openSync(staged, "wx", mode);
  let inode: number;
  try {
    fs.fchmodSync(fd, mode); // the umask would otherwise drop the bits other users read
    fs.writeFileSync(fd, content);
    inode = fs.fstatSync(fd).ino;
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(staged, path);
  return inode;
}

/**
 * Lets login shells in this turn find its pinned runtimes after /etc/profile resets PATH.
 * `tmp` is the turn's TMPDIR under `root`; it is used only when no folder between them is a
 * symlink, so the paths never land in another execution's folder. An existing ~/.bash_profile,
 * the runner's or not, is never read or replaced. A failure leaves login shells as they were.
 * Returns the turn's cleanup: it removes the profile this call wrote unless someone changed it,
 * so the account home keeps no trace of the turn.
 */
export function keepRuntimePathInLoginShells(
  home: string,
  root: string,
  tmp: string,
  binPaths: readonly string[],
): () => void {
  const none = () => {};
  if (!binPaths.length) return none;
  try {
    if (fs.realpathSync(tmp) !== join(fs.realpathSync(root), relative(root, tmp))) return none;
    replaceFile(join(tmp, RUNTIME_PATH_FILE), `${binPaths.join(delimiter)}\n`, 0o600);
    const profile = join(home, ".bash_profile");
    if (fs.lstatSync(profile, { throwIfNoEntry: false })) return none;
    // Readable by both agent users: a later turn may run as the other one.
    const inode = replaceFile(profile, PROFILE, 0o644);
    return () => {
      try {
        const now = fs.lstatSync(profile, { throwIfNoEntry: false });
        if (now?.isFile() && now.ino === inode && fs.readFileSync(profile, "utf8") === PROFILE)
          fs.unlinkSync(profile);
      } catch (error) {
        journalCaught(error, "login-profile.removeProfile", null, "the inert profile stays");
      }
    };
  } catch (error) {
    journalCaught(
      error,
      "login-profile.write",
      null,
      "login shells keep the PATH /etc/profile sets",
    );
    return none;
  }
}
