import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

const MARKER = "# Written by the Paws runner.";
const RUNTIME_PATH_FILE = ".paws-runtime-path";

// Without a runtime path file this does what bash does when there is no ~/.bash_profile,
// so a later turn on the same account home starts its login shells unchanged.
const PROFILE = `${MARKER} It puts the turn's pinned runtime bin folders first again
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
function replaceFile(path: string, content: string): void {
  const staged = `${path}.paws-${randomBytes(6).toString("hex")}`;
  writeFileSync(staged, content, { mode: 0o600, flag: "wx" });
  renameSync(staged, path);
}

export function keepRuntimePathInLoginShells(
  home: string,
  tmp: string,
  binPaths: readonly string[],
): void {
  if (!binPaths.length) return;
  replaceFile(join(tmp, RUNTIME_PATH_FILE), `${binPaths.join(delimiter)}\n`);
  const profile = join(home, ".bash_profile");
  const existing = lstatSync(profile, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) return;
    const current = readFileSync(profile, "utf8");
    if (!current.startsWith(MARKER) || current === PROFILE) return;
  }
  replaceFile(profile, PROFILE);
}
