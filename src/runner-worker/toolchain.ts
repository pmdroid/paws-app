import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { languagePath, languageRunners, type LanguageMatch } from "../plugins";
import { formatToolchainQuestion } from "../runner-protocol";

export function missingToolchainQuestion(
  worktree: string,
  path: string,
  languages: readonly LanguageMatch[] = [],
): string | undefined {
  const missing = new Map<string, { manifest: string; count: number }>();
  const entries = new Map<string, string>();
  const base = realpathSync(worktree);
  for (const match of languages) {
    const plugin = languageRunners.find(
      (p) => p.language.id === match.id && p.language.version === match.version,
    );
    if (!plugin) continue;
    for (const directory of match.roots) {
      if (!languagePath(directory)) continue;
      const root = join(base, directory);
      // Security: A candidate can replace a trusted directory or manifest with a symlink.
      if (!existsSync(root) || realpathSync(root) !== root || !lstatSync(root).isDirectory())
        continue;
      const stat = (dir: string, name: string) => {
        const entry = lstatSync(join(dir, name), { throwIfNoEntry: false });
        return entry?.isFile() ? entry : undefined;
      };
      const tools = plugin.tools({
        has: (file) => !!stat(root, file),
        read(file) {
          const entry = stat(root, file);
          return entry && entry.size <= 256 * 1024
            ? readFileSync(join(root, file), "utf8")
            : undefined;
        },
        inherited(file) {
          for (let at = root; ; at = dirname(at)) {
            if (stat(at, file)) return true;
            if (at === base) return false;
          }
        },
      });
      for (const { binary, name, version, marker } of tools) {
        if (Bun.which(binary, { PATH: path, cwd: worktree })) continue;
        const current = missing.get(binary);
        if (current) current.count++;
        else
          missing.set(binary, {
            manifest: directory ? directory + "/" + marker : marker,
            count: 1,
          });
        if (!entries.has(name)) entries.set(name, version);
      }
    }
  }
  if (!missing.size) return;
  const descriptions = [...missing].map(
    ([tool, { manifest, count }]) =>
      `${manifest.slice(0, 1000)}${count > 1 ? ` (and ${count - 1} other manifests)` : ""} needs ${tool}, which isn't installed on the runner.`,
  );
  const toolVersions =
    existsSync(join(worktree, ".tool-versions")) &&
    !existsSync(join(worktree, "mise.toml")) &&
    !existsSync(join(worktree, ".mise.toml"));
  return formatToolchainQuestion({
    descriptions,
    file: toolVersions ? ".tool-versions" : "mise.toml",
    entries: [...entries].map(([name, version]) => ({ name, version })),
  });
}
