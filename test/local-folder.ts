import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const GIT_ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/nonexistent",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Ada",
  GIT_AUTHOR_EMAIL: "ada@example.invalid",
  GIT_COMMITTER_NAME: "Ada",
  GIT_COMMITTER_EMAIL: "ada@example.invalid",
  // Why: A commit starts Git's own upkeep in the background, and its lock file comes and goes.
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};

export const gitIn = (cwd: string, ...args: string[]) => gitFeed(cwd, "", ...args);

export async function gitFeed(cwd: string, input: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["/usr/bin/git", ...args], {
    cwd,
    env: GIT_ENV,
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args[0]} ended with ${code}: ${err}`);
  return out.trim();
}

/* Why: The owner's folder as people have it: only `master`, no remote, and work not committed yet. */
export async function ownersFolder(path: string, files: Record<string, string> = {}) {
  mkdirSync(path, { recursive: true });
  await gitIn(path, "init", "--quiet", "--initial-branch=master");
  const all: Record<string, string> = {
    "README.md": "Committed\n",
    "src/app.txt": "app\n",
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(join(path, name, ".."), { recursive: true });
    writeFileSync(join(path, name), text);
  }
  await gitIn(path, "add", "--all");
  await gitIn(path, "commit", "--quiet", "--message=First");
  writeFileSync(join(path, "README.md"), "Changed, not committed\n");
  writeFileSync(join(path, "staged.txt"), "Staged, not committed\n");
  await gitIn(path, "add", "staged.txt");
  writeFileSync(join(path, "notes.txt"), "Never added\n");
  return { path, head: await gitIn(path, "rev-parse", "HEAD") };
}

/* Why: Every entry with its kind, mode, content and times. A file that Git makes and removes again
 * still changes the time of its directory.
 */
export function folderState(path: string): string[] {
  const seen: string[] = [];
  const visit = (at: string, name: string) => {
    const stat = lstatSync(at, { bigint: true });
    const content = stat.isFile()
      ? createHash("sha256").update(readFileSync(at)).digest("hex")
      : stat.isSymbolicLink()
        ? readlinkSync(at)
        : "";
    seen.push(
      [name, stat.mode, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, content].join(" "),
    );
    if (stat.isDirectory())
      for (const child of readdirSync(at).sort()) visit(join(at, child), `${name}/${child}`);
  };
  visit(path, ".");
  return seen;
}
