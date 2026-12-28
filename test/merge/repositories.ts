import { generateKeyPairSync } from "node:crypto";
import { execFile } from "node:child_process";
import { expect } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { defaultGitExec, type GitExec } from "../../src/git";
import { type GitHubResponse } from "../../packages/plugin-github/src/host-fault";
import {
  fakeMergeReadiness,
  fakeRequiredChecks,
  INSTALLATION_PERMISSIONS,
  type GitHubClient,
  type SerialMergeInput,
} from "../../packages/plugin-github/src/github";

export const exec = promisify(execFile);
export const { privateKey: PRIVATE_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

export const timedOut =
  "fatal: unable to access 'https://github.com/pmdroid/paws-app.git/': Connection timed out after 300047 milliseconds\n";

export function networkExec(
  bare: string,
  onCall: (command: "fetch" | "push", args: string[]) => Promise<void>,
): GitExec {
  const real = defaultGitExec();
  return async (args, options) => {
    const command = args.includes("push") ? "push" : args.includes("fetch") ? "fetch" : null;
    if (command && args.includes(bare)) await onCall(command, args);
    return real(args, options);
  };
}

export function lane(
  repo: { bare: string; work: string },
  client: GitHubClient,
  pr: number,
): SerialMergeInput & { remoteUrl: string } {
  return {
    ...creds(client),
    worktree: repo.work,
    issue: "ENG-8",
    prNumber: pr,
    remoteUrl: repo.bare,
  };
}

export function readinessHead(req: { body?: unknown }): string | undefined {
  return (req.body as { variables?: { head?: string } }).variables?.head;
}

export async function revParse(dir: string, ref: string): Promise<string> {
  return (await exec("git", ["-C", dir, "rev-parse", ref])).stdout.trim();
}

export async function remoteBranch(bare: string, branch: string): Promise<string> {
  return (
    await exec("git", ["--git-dir", bare, "rev-parse", `refs/heads/${branch}`])
  ).stdout.trim();
}

export function creds(client: GitHubClient) {
  return {
    owner: "pmdroid",
    repo: "paws-demo",
    appId: "11",
    installationId: "22",
    privateKeyPem: PRIVATE_KEY,
    client,
  };
}

export function tokenBody(token: string) {
  return {
    token,
    expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    repository_selection: "selected",
    repositories: [{ name: "paws-demo", full_name: "pmdroid/paws-demo" }],
    permissions: { ...INSTALLATION_PERMISSIONS, metadata: "read" },
  };
}

export function tokenClient(next: () => string): GitHubClient {
  return {
    async request(req) {
      if (!req.path.endsWith("/access_tokens")) return { status: 404, body: {} };
      return { status: 201, body: tokenBody(next()) };
    },
  };
}

export function mergingClient(
  bare: string,
  sink: string[],
  onMerge?: (req: { body?: unknown }) => GitHubResponse | null,
): GitHubClient {
  let n = 0;
  return {
    async request(req) {
      if (req.path === "/graphql") {
        const head = readinessHead(req);
        if (head === undefined)
          return {
            status: 200,
            body: { data: { repository: { pullRequest: { reviewDecision: null } } } },
          };
        return { status: 200, body: fakeMergeReadiness(head) };
      }
      if (req.path.endsWith("/access_tokens")) {
        n += 1;
        const token = `ghs_merge_${n}`;
        sink.push(token);
        return { status: 201, body: tokenBody(token) };
      }
      if (req.path.endsWith("/merge")) {
        const custom = onMerge?.(req);
        if (custom) return custom;
        const sha = await squashBranch(bare, req);
        return { status: 200, body: { sha, merged: true, message: "merged" } };
      }
      return fakeRequiredChecks(req) ?? { status: 404, body: {} };
    },
  };
}

export async function squashBranch(bare: string, req: { body?: unknown }): Promise<string> {
  const body = req.body as { sha?: string; commit_message?: string };
  expect(body.commit_message?.split("\n")[0]).toMatch(/^Fixes ENG-/);
  expect(body.sha).toMatch(/^[0-9a-f]{40}$/);
  const tmp = await mkdtemp(path.join(tmpdir(), "paws-squash-"));
  try {
    await exec("git", ["clone", bare, tmp]);
    await gitIdentity(tmp);
    const listed = (
      await exec("git", [
        "-C",
        tmp,
        "for-each-ref",
        "--format=%(objectname) %(refname)",
        "refs/remotes/origin/paws",
      ])
    ).stdout.trim();
    const match = listed.split("\n").find((line) => line.startsWith(`${body.sha} `));
    if (!match) throw new Error(`no pushed branch at ${body.sha}`);
    const ref = match.slice(body.sha!.length).trim();
    await exec("git", ["-C", tmp, "merge", "--squash", ref]);
    await exec("git", ["-C", tmp, "commit", "-m", body.commit_message ?? "squash"]);
    await exec("git", ["-C", tmp, "push", "origin", "HEAD:main"]);
    return (await exec("git", ["-C", tmp, "rev-parse", "HEAD"])).stdout.trim();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function gitIdentity(dir: string): Promise<void> {
  await exec("git", ["-C", dir, "config", "user.email", "paws-test@example.com"]);
  await exec("git", ["-C", dir, "config", "user.name", "Paws Test"]);
  await exec("git", ["-C", dir, "config", "commit.gpgsign", "false"]);
}

export async function oneClone(): Promise<{
  root: string;
  bare: string;
  work: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "paws-gh-"));
  const bare = path.join(root, "origin.git");
  const work = path.join(root, "work");
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, work]);
  await gitIdentity(work);
  await writeFile(
    path.join(work, "file.txt"),
    `${Array.from({ length: 20 }, (_, index) => `line-${index + 1}`).join("\n")}\n`,
  );
  await exec("git", ["-C", work, "add", "file.txt"]);
  await exec("git", ["-C", work, "commit", "-m", "init"]);
  await exec("git", ["-C", work, "push", "origin", "HEAD:main"]);
  return { root, bare, work, cleanup: () => rm(root, { recursive: true, force: true }) };
}

export async function twoClones(): Promise<{
  bare: string;
  wtA: string;
  wtB: string;
  cleanup: () => Promise<void>;
}> {
  const repo = await oneClone();
  const wtB = path.join(repo.root, "wtB");
  await exec("git", ["clone", repo.bare, wtB]);
  await gitIdentity(wtB);
  return { bare: repo.bare, wtA: repo.work, wtB, cleanup: repo.cleanup };
}

export async function cloneOf(bare: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "paws-other-"));
  await exec("git", ["clone", bare, dir]);
  await gitIdentity(dir);
  return dir;
}

export async function commitFile(dir: string, file: string, contents: string): Promise<void> {
  await writeFile(path.join(dir, file), contents);
  await exec("git", ["-C", dir, "add", file]);
  await exec("git", ["-C", dir, "commit", "-m", `edit ${file}`]);
}

export async function showMain(bare: string, file: string): Promise<string> {
  const tmp = await mkdtemp(path.join(tmpdir(), "paws-show-"));
  try {
    await exec("git", ["clone", bare, tmp]);
    return await readFile(path.join(tmp, file), "utf8");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
