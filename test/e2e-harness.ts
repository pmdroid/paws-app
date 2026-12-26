import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { cloneRunner } from "./helpers";
import { candidateRef, mirrorPath, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import type { FakeScript } from "../src/acp/testing/script";
import {
  getRun,
  getWorkItem,
  listJobs,
  listWorkItems,
  recordItemCandidate,
  type Db,
  type Job,
  type JobLoop,
} from "../src/db";
import type { Orchestrator } from "../src/loop";
import { defaultGitExec, type GitExec } from "../src/git";
import {
  INSTALLATION_PERMISSIONS,
  fakeMergeReadiness,
  fakeRequiredChecks,
  type createFakeGitHub,
  type GitHubClient,
  type GitHubResponse,
} from "../src/github";

const exec = promisify(execFile);
const baseGitExec = defaultGitExec();

export const unownedGitExec: GitExec = (args, { signal: _signal, ...options }) =>
  baseGitExec(args, options);

export const FAST_CHECK_EXEC =
  '["sh", "-c", "test -f ok.txt && (! test -f header.txt || grep -q header ok.txt)"]';

export const CLOSEOUT_POLICY = `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ${FAST_CHECK_EXEC}
    timeoutSeconds: 60
  - id: adversarial-review
    kind: review
    gate: beforePR
    skill: .agents/skills/adversarial-review/SKILL.md
    independence:
      differentSession: true
      differentModel: true
    failOn: P1
`;

const REVIEW_SKILL = `---
name: adversarial-review
description: Review the candidate. Report findings. Do not decide acceptance.
---

# Review

Report findings. An empty list means the change is fine.
`;

const SEEDED_TEST = `import { expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

test("seeded check", () => {
  expect(existsSync("ok.txt")).toBe(true);
  if (existsSync("header.txt")) {
    expect(readFileSync("ok.txt", "utf8").includes("header")).toBe(true);
  }
});
`;

const ORIGIN_PLACEHOLDER = "__PAWS_TEMPLATE_ORIGIN__";
const CACHE = path.join(import.meta.dir, "..", "node_modules", ".cache");
const repoTemplates = new Map<string, Promise<string>>();

export function cachedGitRepo(
  files: Record<string, string>,
  commitMessage = "init",
): Promise<string> {
  const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  const hash = createHash("sha256");
  hash.update(`v2:${commitMessage}\0`);
  for (const [file, content] of entries) {
    hash.update(file);
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  const key = hash.digest("hex").slice(0, 16);
  const existing = repoTemplates.get(key);
  if (existing !== undefined) return existing;
  const templateDir = path.join(CACHE, `paws-git-template-${key}`);
  const promise = (async () => {
    if (existsSync(path.join(templateDir, "origin.git", "HEAD"))) return templateDir;
    mkdirSync(CACHE, { recursive: true });
    const work = mkdtempSync(path.join(CACHE, "paws-git-build-"));
    try {
      const bare = path.join(work, "origin.git");
      const seed = path.join(work, "seed");
      await exec("git", ["init", "--quiet", "--bare", "-b", "main", bare]);
      await exec("git", ["clone", "--quiet", bare, seed]);
      await gitIdentity(seed);
      for (const [file, content] of entries) {
        const target = path.join(seed, file);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content);
      }
      await exec("git", ["-C", seed, "add", "."]);
      await exec("git", ["-C", seed, "commit", "--quiet", "-m", commitMessage]);
      await exec("git", ["-C", seed, "push", "--quiet", "origin", "HEAD:main"]);
      await exec("git", ["-C", seed, "remote", "set-url", "origin", ORIGIN_PLACEHOLDER]);
      try {
        renameSync(work, templateDir);
      } catch (error) {
        if (!existsSync(path.join(templateDir, "origin.git", "HEAD"))) throw error;
      }
      return templateDir;
    } finally {
      if (existsSync(work)) rmSync(work, { recursive: true, force: true });
    }
  })();
  repoTemplates.set(key, promise);
  return promise;
}

export async function copySeededRepo(
  files: Record<string, string>,
  bare: string,
  seed?: string,
  commitMessage = "init",
): Promise<void> {
  const cached = await cachedGitRepo(files, commitMessage);
  cpSync(path.join(cached, "origin.git"), bare, { recursive: true });
  if (seed !== undefined) {
    cpSync(path.join(cached, "seed"), seed, { recursive: true });
    const configPath = path.join(seed, ".git", "config");
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replaceAll(ORIGIN_PLACEHOLDER, bare),
    );
  }
}

const DEFAULT_E2E_FILES: Record<string, string> = {
  ".agents/closeout.yaml": CLOSEOUT_POLICY,
  ".agents/skills/adversarial-review/SKILL.md": REVIEW_SKILL,
  "check.test.ts": SEEDED_TEST,
  "README.md": "paws demo\n",
};

export async function repoLayout(tmpPrefix: string): Promise<{
  root: string;
  bare: string;
  pawsRoot: string;
  home: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(tmpdir(), tmpPrefix));
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const pawsRoot = path.join(root, "paws");
  const home = path.join(root, "home");
  await mkdir(home, { recursive: true });
  await mkdir(pawsRoot, { recursive: true });
  await copySeededRepo(DEFAULT_E2E_FILES, bare, seed);
  return {
    root,
    bare,
    pawsRoot,
    home,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export async function gitIdentity(dir: string): Promise<void> {
  await exec("git", ["-C", dir, "config", "user.email", "paws-test@example.com"]);
  await exec("git", ["-C", dir, "config", "user.name", "Paws Test"]);
  await exec("git", ["-C", dir, "config", "commit.gpgsign", "false"]);
}

export async function stateOfPg(db: Db, identifier: string): Promise<string | null> {
  const items = await listWorkItems(db);
  return items.find((item) => item.linearIdentifier === identifier)?.state ?? null;
}

const RESTART_REASONS = new Set(["findings", "ci", "review", "conflict"]);

async function pendingRestart(db: Db): Promise<boolean> {
  const jobs = (await listJobs(db))
    .filter((job) => job.queue === "run.resume" && job.status === "pending")
    .sort((a, b) => a.id - b.id);
  for (const job of jobs) {
    const payload = job.payload as { itemId?: string; reason?: string } | null;
    if (!payload?.itemId || !RESTART_REASONS.has(payload.reason ?? "")) continue;
    if ((await getWorkItem(db, payload.itemId))?.state === "queued") return true;
  }
  return false;
}

export async function tickWithRestartsPg(
  jobs: JobLoop,
  orchestrator: Orchestrator,
  db: Db,
): Promise<Job | null> {
  const first = await jobs.tick();
  for (let turn = 0; turn < 4; turn++) {
    if (!(await pendingRestart(db))) break;
    await orchestrator.reconcileExecution();
    await jobs.tick(["run.resume"]);
    if (first?.queue === "github.merge") await jobs.tick(["github.merge"]);
  }
  return first;
}

export function cloneRunnerPg(
  repository: { owner: string; repo: string },
  agent: (options: RunAgentOptions) => Promise<RunAgentResult>,
  db: Db,
) {
  const run = cloneRunner(repository, agent);
  return async (options: RunAgentOptions): Promise<RunAgentResult> => {
    const mirror = mirrorPath(options.pawsRoot, repository.owner, repository.repo);
    const ref = candidateRef(options.itemId);
    const sha = () =>
      Bun.spawnSync(["/usr/bin/git", "--git-dir", mirror, "rev-parse", "--verify", "-q", ref]);
    const held = sha().exitCode === 0;
    const result = await run(options);
    if (!held || options.role !== "implementer") return result;
    const item = await getWorkItem(db, (await getRun(db, options.runId))?.itemId ?? "");
    if (item)
      await recordItemCandidate(db, {
        itemId: item.id,
        sha: sha().stdout.toString().trim(),
        branch: item.branchName,
        recordedAt: Date.now(),
      });
    return result;
  };
}

export function emptyReview(): FakeScript {
  return {
    steps: [
      {
        type: "update",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "[]" },
        },
      },
      { type: "end", stopReason: "end_turn" },
    ],
  };
}

export function writeOk(worktree: string, content = "ok\n"): FakeScript["steps"][number] {
  return { type: "fs_write", path: path.join(worktree, "ok.txt"), content };
}

export function isMergeReadiness(req: { path: string; body?: unknown }): boolean {
  return (
    req.path === "/graphql" &&
    typeof (req.body as { variables?: { head?: unknown } } | undefined)?.variables?.head ===
      "string"
  );
}

export function githubClient(
  bare: string,
  github: ReturnType<typeof createFakeGitHub>,
  seen: string[] = [],
  repository = { owner: "pmdroid", repo: "paws-demo" },
): GitHubClient {
  const fullName = `${repository.owner}/${repository.repo}`;
  let n = 0;
  const mergeShas = new Map<number, string>();
  const heads = new Map<number, string>();
  const revision = (...args: string[]) =>
    exec("git", ["--git-dir", bare, ...args])
      .then(({ stdout }) => stdout.trim())
      .catch(() => null);
  const tip = (branch: string) => revision("rev-parse", "--verify", `refs/heads/${branch}`);
  const pullBody = async (number: number) => {
    const pull = github.opened[number - 1];
    if (!pull) return null;
    const merged = mergeShas.get(number);
    const head = heads.get(number) ?? (await tip(pull.head));
    const from = { full_name: pull.repository };
    return {
      number,
      html_url: `https://github.com/${fullName}/pull/${number}`,
      title: pull.title,
      body: pull.body,
      user: { login: "paws[bot]", type: "Bot" },
      state: merged ? "closed" : "open",
      merged: merged !== undefined,
      merged_at: merged ? "2026-01-01T00:05:00Z" : null,
      merge_commit_sha: merged ?? null,
      mergeable: merged ? null : true,
      mergeable_state: merged ? "unknown" : "clean",
      created_at: "2026-01-01T00:00:00Z",
      head: { ref: pull.head, sha: head, repo: from },
      base: { ref: pull.base, sha: await tip(pull.base), repo: from },
    };
  };
  return {
    async request(req): Promise<GitHubResponse> {
      seen.push(req.path);
      if (req.path === "/graphql") {
        const { query, variables } = req.body as { query: string; variables: { head: string } };
        if (query.includes("query MergeQueueExists"))
          return { status: 200, body: { data: { repository: { mergeQueue: null } } } };
        const main = (await tip("main")) ?? undefined;
        return { status: 200, body: fakeMergeReadiness(variables.head, main) };
      }
      const required = fakeRequiredChecks(req);
      if (required) return required;
      if (req.path.endsWith("/access_tokens")) {
        n += 1;
        await github.mintInstallationToken({
          installationId: "2",
          repository: fullName,
        });
        return {
          status: 201,
          body: {
            token: `ghs_e2e_${n}`,
            expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
            repository_selection: "selected",
            repositories: [{ name: repository.repo, full_name: fullName }],
            permissions: (req.body as { permissions?: object })?.permissions ?? {
              ...INSTALLATION_PERMISSIONS,
              metadata: "read",
            },
          },
        };
      }
      if (req.method === "POST" && req.path.endsWith("/labels")) {
        if (req.path.includes("/issues/")) return { status: 200, body: [{ name: "paws" }] };
        return { status: 201, body: { name: "paws" } };
      }
      if (req.method === "POST" && req.path.endsWith("/pulls")) {
        const body = req.body as { title: string; head: string; base: string; body: string };
        const opened = await github.open({
          repository: fullName,
          title: body.title,
          head: body.head,
          base: body.base,
          body: body.body,
        });
        return {
          status: 201,
          body: { number: opened.number, html_url: opened.url, body: body.body },
        };
      }
      if (["GET", "PATCH"].includes(req.method) && /\/pulls\/\d+$/.test(req.path)) {
        const number = Number(req.path.split("/").at(-1));
        const pull = github.opened[number - 1];
        if (pull && req.method === "PATCH")
          Object.assign(pull, req.body as { title?: string; body?: string });
        const body = await pullBody(number);
        return body ? { status: 200, body } : { status: 404, body: {} };
      }
      const listing = /\/pulls\?(.*)$/.exec(req.path);
      const query = new URLSearchParams(listing?.[1]);
      const listedHead = query.get("head");
      if (req.method === "GET" && listedHead) {
        const ref = listedHead.slice(listedHead.indexOf(":") + 1);
        const state = query.get("state") ?? "open";
        const pulls = await Promise.all(github.opened.map((_, index) => pullBody(index + 1)));
        const listed = pulls.filter(
          (pull) => pull?.head.ref === ref && (state === "all" || pull.state === state),
        );
        return { status: 200, body: listed };
      }
      const range = /\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})\?per_page=1$/.exec(req.path);
      if (req.method === "GET" && range) {
        const base = await revision("merge-base", range[1]!, range[2]!);
        return base
          ? { status: 200, body: { merge_base_commit: { sha: base } } }
          : { status: 404, body: {} };
      }
      const branch = /\/git\/ref\/heads\/(main|paws\/.+)$/.exec(req.path)?.[1];
      if (req.method === "GET" && branch) {
        const sha = await tip(branch);
        return sha
          ? { status: 200, body: { object: { type: "commit", sha } } }
          : { status: 404, body: {} };
      }
      if (req.method === "PUT" && req.path.endsWith("/merge")) {
        const body = req.body as { sha?: string; commit_message?: string };
        const number = Number(req.path.split("/").at(-2));
        await github.merge({
          repository: fullName,
          number,
          expectedHeadSha: body.sha ?? "",
        });
        const sha = await squashBranch(bare, body.sha ?? "", body);
        mergeShas.set(number, sha);
        heads.set(number, body.sha ?? "");
        return { status: 200, body: { sha, merged: true } };
      }
      return { status: 404, body: {} };
    },
  };
}

async function squashBranch(
  bare: string,
  expected: string,
  body: { commit_message?: string },
): Promise<string> {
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
    const match = listed.split("\n").find((line) => line.startsWith(`${expected} `));
    if (!match) throw new Error(`no pushed branch at ${expected}`);
    const ref = match.slice(expected.length).trim();
    await exec("git", ["-C", tmp, "merge", "--squash", ref]);
    await exec("git", ["-C", tmp, "commit", "-m", body.commit_message ?? "squash"]);
    await exec("git", ["-C", tmp, "push", "origin", "HEAD:main"]);
    return (await exec("git", ["-C", tmp, "rev-parse", "HEAD"])).stdout.trim();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
