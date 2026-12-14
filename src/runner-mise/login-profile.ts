import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

const MARKER = "# Written by the Paws runner.";
const RUNTIME_PATH_FILE = ".paws-runtime-path";

const PROFILE = `${MARKER} It puts the turn's pinned runtime bin folders first again
# after /etc/profile, then reads ~/.profile as a login shell would without this file.
if [ -n "\${TMPDIR:-}" ] && [ -r "$TMPDIR/${RUNTIME_PATH_FILE}" ]; then
  IFS= read -r paws_runtime_path < "$TMPDIR/${RUNTIME_PATH_FILE}" || true
  if [ -n "$paws_runtime_path" ]; then PATH="$paws_runtime_path\${PATH:+:$PATH}"; export PATH; fi
  unset paws_runtime_path
fi
if [ -f "$HOME/.profile" ]; then . "$HOME/.profile"; fi
`;

export function keepRuntimePathInLoginShells(
  home: string,
  tmp: string,
  binPaths: readonly string[],
): void {
  if (!binPaths.length) return;
  writeFileSync(join(tmp, RUNTIME_PATH_FILE), `${binPaths.join(delimiter)}\n`, { mode: 0o600 });
  const profile = join(home, ".bash_profile");
  const existing = lstatSync(profile, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) return;
    const current = readFileSync(profile, "utf8");
    if (!current.startsWith(MARKER) || current === PROFILE) return;
  }
  const staged = `${profile}.paws-${process.pid}`;
  writeFileSync(staged, PROFILE, { mode: 0o600 });
  renameSync(staged, profile);
}
