import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakeRepositoryAccess, type RepositorySource } from "../src/git";

type Person = { name: string; email: string };

/* Why: A repository on disk answers Git the way a code host does. */
export function createGitRemote(files: Record<string, string> = { "README.md": "# Acme\n" }) {
  const dir = mkdtempSync(path.join(tmpdir(), "paws-git-remote-"));
  const run = (args: string[], who: Person = { name: "Acme", email: "acme@example.com" }) =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: "pipe",
      env: {
        PATH: "/usr/bin:/bin",
        HOME: dir,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: who.name,
        GIT_AUTHOR_EMAIL: who.email,
        GIT_COMMITTER_NAME: who.name,
        GIT_COMMITTER_EMAIL: who.email,
      },
    }).trim();
  const commit = (
    changed: Record<string, string | Uint8Array | null>,
    who?: Person,
    message = "Work",
  ) => {
    for (const [name, content] of Object.entries(changed)) {
      const file = path.join(dir, name);
      mkdirSync(path.dirname(file), { recursive: true });
      if (content === null) rmSync(file);
      else writeFileSync(file, content);
    }
    run(["add", "--all"], who);
    run(["commit", "-qm", message], who);
    return run(["rev-parse", "HEAD"]);
  };
  run(["init", "-q", "-b", "main"]);
  run(["config", "uploadpack.allowFilter", "true"]);
  const start = commit(files);
  const access = createFakeRepositoryAccess({ "acme/widgets": dir });
  const source: RepositorySource = { access, repository: "acme/widgets" };
  return {
    dir,
    start,
    run,
    commit,
    access,
    source,
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
