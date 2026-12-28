import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/* A one-commit repository a work command can name: as a bundle for a worker, and through
 * `networkGit` for a runtime that clones it. */
export function sourceRepository(root: string, files: Record<string, string> = {}) {
  const source = join(root, "source-repository");
  const git = (args: string[], cwd = source) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();
  mkdirSync(source, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), content);
  }
  git(["add", "-A"]);
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  git([...author, "commit", "-q", "--allow-empty", "-m", "fixture"]);
  const bundle = join(root, "source-repository.bundle");
  git(["bundle", "create", "-q", bundle, "--all"]);
  return {
    path: source,
    repository: { id: "acme/widgets", baseSha: git(["rev-parse", "HEAD"]) },
    bundle,
    async networkGit(input: { operation: "clone" | "fetch"; cwd: string; dest?: string }) {
      if (input.operation === "clone")
        git(["clone", "-q", "--bare", source, input.dest!], input.cwd);
      else git(["fetch", "-q", source, "+refs/heads/*:refs/heads/*"], input.dest!);
    },
  };
}
