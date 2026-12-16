import { candidateSize } from "../src/loop/narrow-back";
import { isTransient } from "../src/core";
import { classifyPathsRisk, gitHubRiskInputs } from "../src/loop/candidate-risk";
import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { tempStore } from "./pglite";
import { eq } from "drizzle-orm";
import { repositoryAtPath, itemPathId } from "../src/loop";
import {
  GITHUB_BLOB_CACHE_MAX_BYTES,
  githubBlobCache,
  bindWorkItemRepository,
  getWorkItem,
  insertQueuedItem,
} from "../src/db";
import { createGitHubGitReader, type GitHubClient } from "../src/github";
import {
  COMMIT_LOOKUP_UNREACHABLE,
  decision,
  run,
  reviewRequirements,
  createGitReader,
  mergeResultPolicyError,
  POLICY_CHANGED_ON_BOTH_SIDES,
  trustedChangedPaths,
  trustedKnownMain,
  trustedMergeResultPolicyError,
  trustedRootFilesAt,
  useGitReader,
} from "../src/closeout-spec/facade";
import { filled, loadCommitPolicy, loadPolicy } from "../src/closeout-spec/policy/load";
import { ensureCandidateCommits, git as runGit, mergeBaseOf, mirrorPath } from "../src/acp";

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const FILES: Record<string, string> = {
  ".agents/closeout.yaml": [
    'specVersion: "0.1"',
    "items:",
    "  - id: test",
    "    kind: command",
    "    gate: beforePR",
    '    exec: ["bun", "test"]',
    "    timeoutSeconds: 60",
    "  - id: review",
    "    kind: review",
    "    gate: beforePR",
    "    skill: .agents/skills/review/SKILL.md",
    "    independence:",
    "      differentSession: true",
    "      differentModel: false",
    "    failOn: P1",
    "    scope: diff",
    "",
  ].join("\n"),
  ".agents/skills/review/SKILL.md": "# Review\n\nRead the diff.\n",
  ".agents/skills/review/notes.md": "Notes.\n",
  "AGENTS.md": "# Acme\n",
  "src/app.ts": "export {};\n",
};

function fixture(extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "paws-github-reader-"));
  temps.push(root);
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString();
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  for (const [path, contents] of Object.entries({ ...FILES, ...extra })) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), contents);
  }
  git(work, "add", ".");
  git(work, "-c", "user.name=Acme", "-c", "user.email=acme@example.com", "commit", "-qm", "policy");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
  const head = git(work, "rev-parse", "HEAD").trim();
  const calls: string[] = [];
  const client: GitHubClient = {
    async request({ path }) {
      calls.push(path);
      const route = path.replace("/repos/acme/app", "");
      if (route === "/git/ref/heads/main")
        return { status: 200, body: { object: { sha: head, type: "commit" } } };
      const tree = /^\/git\/trees\/([0-9a-f]+)\?recursive=1$/.exec(route);
      if (tree)
        return {
          status: 200,
          body: {
            truncated: false,
            tree: git(work, "ls-tree", "-r", "-t", "-z", tree[1]!)
              .split("\0")
              .filter(Boolean)
              .map((line) => {
                const [meta, entry] = line.split("\t");
                const [mode, type, sha] = meta!.split(" ");
                return { mode, type, sha, path: entry };
              }),
          },
        };
      const compare = /^\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)/.exec(route);
      if (compare) {
        const base = git(work, "merge-base", compare[1]!, compare[2]!).trim();
        const fields = git(work, "diff", "-M", "--name-status", "-z", base, compare[2]!)
          .split("\0")
          .filter(Boolean);
        const files: { filename: string; previous_filename?: string }[] = [];
        for (let index = 0; index < fields.length;) {
          const status = fields[index++]!;
          if (status.startsWith("R"))
            files.push({ previous_filename: fields[index++]!, filename: fields[index++]! });
          else files.push({ filename: fields[index++]! });
        }
        return {
          status: 200,
          body: { merge_base_commit: { sha: base }, files: files.slice(0, 300) },
        };
      }
      const commit = /^\/commits\/([0-9a-f]{40})$/.exec(route);
      if (commit) {
        try {
          git(work, "cat-file", "-e", `${commit[1]!}^{commit}`);
          return { status: 200, body: { sha: commit[1] } };
        } catch {
          return { status: 422, body: { message: "No commit found" } };
        }
      }
      const blob = /^\/git\/blobs\/([0-9a-f]+)$/.exec(route);
      if (blob)
        return {
          status: 200,
          body: {
            encoding: "base64",
            content: execFileSync("git", ["-C", work, "cat-file", "blob", blob[1]!]).toString(
              "base64",
            ),
          },
        };
      return { status: 404, body: { message: "Not Found" } };
    },
  };
  return { work, head, calls, client, home: join(root, "home") };
}

const MIRROR = "/paws/repos/acme/app.git";

function apiReader(
  client: GitHubClient,
  blobs?: Parameters<typeof createGitHubGitReader>[0]["blobs"],
) {
  return createGitHubGitReader({
    locate: (repo) =>
      repo === MIRROR
        ? {
            client,
            owner: "acme",
            repo: "app",
            tokenProvider: { mode: "app" as const, tokenFor: async () => "t" },
          }
        : null,
    ...(blobs ? { blobs } : {}),
  });
}

test("the blob cache keeps blobs up to the limit and skips larger ones", async () => {
  const store = await tempStore();
  try {
    const blobs = githubBlobCache(store.db);
    const atLimit = new Uint8Array(GITHUB_BLOB_CACHE_MAX_BYTES).fill(97);
    await blobs.put("a".repeat(40), atLimit);
    expect(await blobs.get("a".repeat(40))).toEqual(atLimit);
    await blobs.put("b".repeat(40), new Uint8Array(GITHUB_BLOB_CACHE_MAX_BYTES + 1).fill(98));
    expect(await blobs.get("b".repeat(40))).toBeNull();
  } finally {
    await store.close();
  }
});

test("a blob over the cache limit is read whole from GitHub every time", async () => {
  const large = "x".repeat(GITHUB_BLOB_CACHE_MAX_BYTES + 1);
  const { work, calls, client } = fixture({ "docs/large.txt": large });
  const sha = execFileSync("git", ["-C", work, "rev-parse", "HEAD:docs/large.txt"])
    .toString()
    .trim();
  const store = await tempStore();
  try {
    const blobs = githubBlobCache(store.db);
    for (let read = 0; read < 2; read++) {
      calls.length = 0;
      const git = apiReader(client, blobs);
      expect((await git.readBlob(MIRROR, sha)).ok).toBe(false);
      expect(await git.fill(MIRROR)).toBe(true);
      const result = await git.readBlob(MIRROR, sha);
      expect(result.ok && Buffer.from(result.bytes).toString()).toBe(large);
      expect(calls).toEqual([`/repos/acme/app/git/blobs/${sha}`]);
    }
    expect(await blobs.get(sha)).toBeNull();
  } finally {
    await store.close();
  }
});

test("the GitHub reader loads the same policy as the mirror reader at the same commit", async () => {
  const { work, head, calls, client } = fixture();
  const fromMirror = await loadPolicy({ repo: work, git: createGitReader() });
  const git = apiReader(client);
  const fromApi = await loadPolicy({ repo: MIRROR, git });
  expect(fromMirror.ok).toBe(true);
  expect(fromApi).toEqual(fromMirror);
  expect(git.mainCommit(MIRROR)).toBe(head);
  expect(calls.filter((path) => path.includes("/git/trees/"))).toHaveLength(1);

  calls.length = 0;
  expect(await loadCommitPolicy({ repo: MIRROR, git }, head)).toEqual(
    await loadCommitPolicy({ repo: work, git: createGitReader() }, head),
  );
  expect(calls).toEqual([]);
  expect(await loadPolicy({ repo: MIRROR, git })).toEqual(fromMirror);
  expect(calls).toEqual(["/repos/acme/app/git/ref/heads/main"]);
});

test("policy blobs read from GitHub are kept in the database for the next reader", async () => {
  const { calls, client } = fixture();
  const store = await tempStore();
  try {
    const blobs = githubBlobCache(store.db);
    const first = await loadPolicy({ repo: MIRROR, git: apiReader(client, blobs) });
    expect(first.ok).toBe(true);
    expect(calls.filter((path) => path.includes("/git/blobs/"))).toHaveLength(3);
    calls.length = 0;
    expect(await loadPolicy({ repo: MIRROR, git: apiReader(client, blobs) })).toEqual(first);
    expect(calls.filter((path) => path.includes("/git/blobs/"))).toEqual([]);
  } finally {
    await store.close();
  }
});

test("a repository the GitHub reader cannot locate reports origin/main as unavailable", async () => {
  const { client } = fixture();
  const loaded = await loadPolicy({ repo: "/elsewhere", git: apiReader(client) });
  expect(loaded).toMatchObject({ ok: false, source: "repo" });
});

test("a cold reader loads a review skill directory with many files", async () => {
  const extra = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [
      `.agents/skills/review/ref-${index}.md`,
      `${index}\n`,
    ]),
  );
  const { work, client } = fixture(extra);
  const fromMirror = await loadPolicy({ repo: work, git: createGitReader() });
  expect(fromMirror.ok).toBe(true);
  expect(await loadPolicy({ repo: MIRROR, git: apiReader(client) })).toEqual(fromMirror);
});

test("facade reads at a commit hydrate a cold reader", async () => {
  const { work, head, client } = fixture();
  useGitReader(apiReader(client));
  try {
    expect(await trustedKnownMain(MIRROR)).toEqual({ ok: true, commit: head });
    const root = await trustedRootFilesAt(MIRROR, head, ["AGENTS.md", "mise.toml"]);
    expect(root.ok && [...root.files.keys()]).toEqual(["AGENTS.md"]);
  } finally {
    useGitReader(null);
  }
  const git = apiReader(client);
  const input = { repo: MIRROR, git };
  expect(await filled(input, () => loadCommitPolicy(input, head))).toEqual(
    await loadCommitPolicy({ repo: work, git: createGitReader() }, head),
  );
});

function sides(main: Record<string, string>, candidate: Record<string, string>) {
  const fixed = fixture();
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", fixed.work, ...args], { stdio: "pipe" })
      .toString()
      .trim();
  const commit = (branch: string, files: Record<string, string>) => {
    git("checkout", "-q", "-B", branch, fixed.head);
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(fixed.work, path)), { recursive: true });
      writeFileSync(join(fixed.work, path), contents);
    }
    git("add", ".");
    git("-c", "user.name=Acme", "-c", "user.email=acme@example.com", "commit", "-qm", branch);
    return git("rev-parse", "HEAD");
  };
  return { ...fixed, main: commit("next-main", main), candidate: commit("candidate", candidate) };
}

async function viaApi(client: GitHubClient, main: string, head: string) {
  useGitReader(apiReader(client));
  try {
    return await trustedMergeResultPolicyError(MIRROR, main, head);
  } finally {
    useGitReader(null);
  }
}

const BROKEN = 'specVersion: "0.1"\nitems:\n  - id: test\n    kind: command\n';

test("with mirrors off, a policy file changed only on the candidate is read at the candidate head", async () => {
  const { work, client, main, candidate } = sides(
    { "src/app.ts": "export const main = 1;\n" },
    { ".agents/closeout.yaml": BROKEN },
  );
  const error = await viaApi(client, main, candidate);
  expect(error).toContain(".agents/closeout.yaml");
  expect(error).toBe(await mergeResultPolicyError(work, main, candidate));
  expect(error?.startsWith(POLICY_CHANGED_ON_BOTH_SIDES)).toBe(false);
});

test("with mirrors off, a policy file changed only on main is read at main", async () => {
  const { work, calls, client, main, candidate } = sides(
    { ".agents/skills/review/notes.md": "Main notes.\n" },
    { "src/app.ts": "export const candidate = 1;\n" },
  );
  expect(await viaApi(client, main, candidate)).toBeUndefined();
  expect(await mergeResultPolicyError(work, main, candidate)).toBeUndefined();
  const notes = execFileSync("git", [
    "-C",
    work,
    "rev-parse",
    `${main}:.agents/skills/review/notes.md`,
  ])
    .toString()
    .trim();
  expect(calls).toContain(`/repos/acme/app/git/blobs/${notes}`);
});

test("with mirrors off, a policy file changed on both sides sends the item back", async () => {
  const { client, main, candidate } = sides(
    { ".agents/skills/review/notes.md": "Main notes.\n" },
    { ".agents/skills/review/notes.md": "Candidate notes.\n" },
  );
  expect(await viaApi(client, main, candidate)).toBe(
    `${POLICY_CHANGED_ON_BOTH_SIDES}: .agents/skills/review/notes.md`,
  );
});

async function changedViaApi(client: GitHubClient, base: string, head: string) {
  useGitReader(apiReader(client));
  try {
    return await trustedChangedPaths(MIRROR, base, head);
  } finally {
    useGitReader(null);
  }
}

test("with mirrors off, changed paths come from GitHub's compare and count a rename as both paths", async () => {
  const { work, calls, client, head, candidate } = sides(
    { "AGENTS.md": "# Main\n" },
    { "src/app.ts": "export const candidate = 1;\n", "docs/new.md": "New.\n" },
  );
  execFileSync("git", ["-C", work, "mv", "src/app.ts", "src/main.ts"]);
  execFileSync("git", [
    "-C",
    work,
    "-c",
    "user.name=Acme",
    "-c",
    "user.email=acme@example.com",
    "commit",
    "-qm",
    "rename",
  ]);
  const renamed = execFileSync("git", ["-C", work, "rev-parse", "HEAD"]).toString().trim();
  calls.length = 0;
  expect(await changedViaApi(client, head, renamed)).toEqual({
    ok: true,
    paths: ["docs/new.md", "src/app.ts", "src/main.ts"],
  });
  expect(calls).toEqual([`/repos/acme/app/compare/${head}...${renamed}?per_page=1`]);
  expect(await trustedChangedPaths(work, head, renamed)).toEqual({
    ok: true,
    paths: ["docs/new.md", "src/app.ts", "src/main.ts"],
  });
  expect(await changedViaApi(client, head, candidate)).toEqual({
    ok: true,
    paths: ["docs/new.md", "src/app.ts"],
  });
});

test("with mirrors off, a compare GitHub cuts off at 300 files is read from the two trees", async () => {
  const many = Object.fromEntries(
    Array.from({ length: 320 }, (_, index) => [`gen/${String(index).padStart(3, "0")}.txt`, "x\n"]),
  );
  const { calls, client, head, candidate } = sides({ "AGENTS.md": "# Main\n" }, many);
  calls.length = 0;
  const read = await changedViaApi(client, head, candidate);
  expect(read).toEqual({ ok: true, paths: Object.keys(many).sort() });
  expect(calls.filter((path) => path.includes("/git/trees/"))).toHaveLength(2);
});

test("with mirrors off, a failed compare leaves the changed paths unavailable", async () => {
  const { client, head } = fixture();
  const read = await changedViaApi(client, head, "f".repeat(40));
  expect(read).toMatchObject({ ok: false });
  expect(!read.ok && read.message).toStartWith("changed paths are unavailable");
});

test("a repository the GitHub reader does not locate keeps its local git diff", async () => {
  const { work, calls, client, head, candidate } = sides(
    { "AGENTS.md": "# Main\n" },
    { "src/app.ts": "local\n" },
  );
  calls.length = 0;
  useGitReader(apiReader(client));
  try {
    expect(await trustedChangedPaths(work, head, candidate)).toEqual({
      ok: true,
      paths: ["src/app.ts"],
    });
  } finally {
    useGitReader(null);
  }
  expect(calls).toEqual([]);
});

test("remote preflight reads review requirements through an explicit cold GitHub reader", async () => {
  const { client, calls } = fixture();
  const result = await reviewRequirements(MIRROR, apiReader(client));
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.items.map((item) => item.id)).toEqual(["review"]);
  expect(calls.some((path) => path.includes("/git/ref/heads/main"))).toBe(true);
  expect(calls.some((path) => path.includes("/git/blobs/"))).toBe(true);
});

test("remote risk classification reads changed paths and the base policy without a mirror", async () => {
  const { work, head: base, client, calls } = fixture({ ".paws/high-risk-paths": "src/app.ts\n" });
  writeFileSync(join(work, "src/app.ts"), "export const changed = true;\n");
  rmSync(join(work, ".paws/high-risk-paths"));
  execFileSync("git", ["-C", work, "add", "."]);
  execFileSync("git", [
    "-C",
    work,
    "-c",
    "user.name=Acme",
    "-c",
    "user.email=acme@example.com",
    "commit",
    "-qm",
    "candidate",
  ]);
  const head = execFileSync("git", ["-C", work, "rev-parse", "HEAD"]).toString().trim();
  const input = await gitHubRiskInputs(apiReader(client), MIRROR, base, head);
  const risk = await classifyPathsRisk({
    git: async () => {
      throw new Error("local Git must not run");
    },
    base,
    changed: input.changed,
    fileGlobs: input.fileGlobs,
    settingsGlobs: [],
  });
  expect(risk.tier).toBe("high");
  expect(risk.paths).toEqual([".paws/high-risk-paths", "src/app.ts"]);
  expect(calls.some((path) => path.includes(`/git/trees/${base}`))).toBe(true);
  expect(calls.some((path) => path.includes("/git/blobs/"))).toBe(true);
});

test("a GitHub outage while reading risk inputs is retried, not classified", async () => {
  const outcome = async (kind: "unavailable" | "invalid") =>
    gitHubRiskInputs(
      { changedPaths: async () => ({ ok: false, stderr: "HTTP 503", kind }) } as never,
      MIRROR,
      "a".repeat(40),
      "b".repeat(40),
    ).catch((error: unknown) => error);
  expect(isTransient(await outcome("unavailable"))).toBe(true);
  expect(isTransient(await outcome("invalid"))).toBe(false);
  const failedFill = await gitHubRiskInputs(
    {
      changedPaths: async () => ({ ok: true, paths: ["a.ts"] }),
      listBlobs: async () => ({ ok: false, stderr: "not read from GitHub yet" }),
      fill: async () => ({ ok: false, stderr: "HTTP 403", kind: "unavailable" }),
    } as never,
    MIRROR,
    "a".repeat(40),
    "b".repeat(40),
  ).catch((error: unknown) => error);
  expect(isTransient(failedFill)).toBe(true);
});

test("production reader locates inspection checkouts by their stored item binding", async () => {
  const { client, home, head } = fixture();
  const store = await tempStore();
  try {
    const id = "01M7DP1GAA120M2M902AX9Q32A";
    await insertQueuedItem(store.db, { id });
    await store.db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ taskKey: "task", linearIdentifier: "ENG-7" })
          .where(eq(q.t.workItem.id, id)),
      ),
    );
    const item = (await getWorkItem(store.db, id))!;
    const bound = { owner: "acme", repo: "app", remoteUrl: "https://github.com/acme/app.git" };
    await bindWorkItemRepository(store.db, id, bound);
    const checkout = join(home, "worktrees", itemPathId(item));
    const makeReader = () =>
      createGitHubGitReader({
        locate: async (path) => {
          const repository = await repositoryAtPath(store.db, home, path);
          return repository
            ? { ...repository, client, tokenProvider: { mode: "app", tokenFor: async () => "t" } }
            : null;
        },
      });
    expect(await repositoryAtPath(store.db, home, checkout)).toEqual(bound);
    expect((await loadPolicy({ repo: checkout, git: makeReader() })).ok).toBe(true);
    expect(await makeReader().changedPaths(checkout, head, head)).toEqual({ ok: true, paths: [] });
    expect((await loadPolicy({ repo: checkout, git: makeReader() })).ok).toBe(true);
    expect(
      await repositoryAtPath(store.db, home, join(home, "worktrees", `forged-${id}`)),
    ).toBeNull();
    expect(await repositoryAtPath(store.db, home, join(checkout, "nested"))).toBeNull();
    expect(await repositoryAtPath(store.db, home, join(home, "repos", "acme", "app.git"))).toEqual(
      bound,
    );
    expect(await repositoryAtPath(store.db, home, join(home, "outside", "app.git"))).toBeNull();
  } finally {
    await store.close();
  }
});

test("the GitHub reader resolves commits that exist and no others", async () => {
  const { head, client } = fixture();
  const git = apiReader(client);
  expect(await git.resolveCommit(MIRROR, head)).toEqual({ sha: head });
  expect(await git.resolveCommit(MIRROR, "f".repeat(40))).toEqual({
    sha: null,
    outcome: "not found",
    repository: "acme/app",
  });
  expect(await git.resolveCommit(MIRROR, "main")).toEqual({
    sha: null,
    outcome: "not a commit id",
  });
  expect(await git.resolveCommit("/elsewhere.git", head)).toEqual({
    sha: null,
    outcome: "no GitHub access",
  });
});

test("with no local mirror, a decision keeps the commits Paws asked about", async () => {
  const { head, client, home } = fixture();
  useGitReader(apiReader(client));
  try {
    const judged = await decision({
      repo: MIRROR,
      base: head,
      head,
      gate: "beforePR",
      evidenceDir: join(home, "evidence"),
    });
    expect(judged.base).toBe(head);
    expect(judged.head).toBe(head);
    expect(judged.message ?? "").not.toContain("does not resolve to a commit");
  } finally {
    useGitReader(null);
  }
});

test("with no local mirror, Closeout's run resolves base and head once, through GitHub", async () => {
  const { work, client, home } = fixture();
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", work, ...args], { stdio: "pipe" })
      .toString()
      .trim();
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(work, "src/app.ts"), "export const changed = 1;\n");
  git("-c", "user.name=Acme", "-c", "user.email=acme@example.com", "commit", "-qam", "change");
  const head = git("rev-parse", "HEAD");
  useGitReader(apiReader(client));
  try {
    const judged = await run({
      repo: MIRROR,
      base,
      head,
      gate: "beforePR",
      candidate: { session: "impl", model: "claude", provider: "anthropic" },
      evidenceDir: join(home, "evidence"),
      pawsHome: home,
    });
    expect(judged.message ?? "").not.toContain("does not resolve to a commit");
  } finally {
    useGitReader(null);
  }
});

test("a wiped Paws home gets the candidate's base and head back from the remote", async () => {
  const { work, home, client, calls } = fixture();
  const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" }).toString().trim();
  const origin = join(work, "..", "origin.git");
  git("-C", origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  const fork = git("-C", work, "rev-parse", "HEAD");
  git("-C", work, "checkout", "-qb", "candidate");
  writeFileSync(join(work, "src/app.ts"), "export const changed = 1;\n");
  git(
    "-C",
    work,
    "-c",
    "user.name=Acme",
    "-c",
    "user.email=acme@example.com",
    "commit",
    "-qam",
    "c",
  );
  git("-C", work, "push", "-q", "origin", "HEAD:refs/heads/work");
  const head = git("-C", work, "rev-parse", "HEAD");
  git("-C", work, "checkout", "-q", "main");
  git("-C", work, "config", "user.name", "Acme");
  git("-C", work, "config", "user.email", "acme@example.com");
  git("-C", work, "commit", "-qm", "main", "--allow-empty");
  const base = git("-C", work, "rev-parse", "HEAD");
  git("-C", work, "push", "-q", "origin", "main");
  const fetches: string[][] = [];
  const restore = (commits = [base, head]) =>
    ensureCandidateCommits({
      remoteUrl: `file://${origin}`,
      owner: "acme",
      repo: "app",
      pawsRoot: home,
      commits,
      networkGit: async (args) => {
        fetches.push(args);
        return git(...args);
      },
    });
  const path = await restore();
  expect(path).toBe(mirrorPath(home, "acme", "app"));
  expect(git("--git-dir", path, "rev-parse", `${head}^{commit}`)).toBe(head);
  expect(git("--git-dir", path, "diff", "--name-only", base, head)).toBe("src/app.ts");
  await restore();
  expect(fetches).toHaveLength(1);
  const reader = apiReader(client);
  const fallback = async (a: string, b: string) => {
    const view = await reader.compare(MIRROR, a, b);
    if (!view.ok) throw new Error(view.stderr);
    await restore([view.mergeBase]);
    return view.mergeBase;
  };
  expect(await mergeBaseOf(work, base, head, fallback)).toBe(fork);
  expect(calls).toEqual([]);
  await expect(runGit(["-C", path, "diff", `${base}...${head}`])).rejects.toThrow("no merge base");
  const resolved = await mergeBaseOf(path, base, head, fallback);
  expect(resolved).toBe(fork);
  expect(fetches).toHaveLength(2);
  expect(calls).toEqual([`/repos/acme/app/compare/${base}...${head}?per_page=1`]);
  expect(git("-C", path, "diff", "--name-only", `${resolved}..${head}`)).toBe(
    git("-C", work, "diff", "--name-only", `${base}...${head}`),
  );
  const sized = await candidateSize(runGit, path, base, head, async () => resolved);
  expect(sized).toEqual({ head, files: 1, lines: 2 });
});

async function missingHead(status: number) {
  const { head, client, home } = fixture();
  const missing = "e".repeat(40);
  const failing: GitHubClient = {
    async request(input) {
      if (input.path.endsWith(`/commits/${missing}`)) return { status, body: { message: "x" } };
      return client.request(input);
    },
  };
  useGitReader(apiReader(failing));
  try {
    return (
      await run({
        repo: MIRROR,
        base: head,
        head: missing,
        gate: "beforePR",
        candidate: { session: "impl", model: "claude", provider: "anthropic" },
        evidenceDir: join(home, "evidence"),
        pawsHome: home,
      })
    ).message;
  } finally {
    useGitReader(null);
  }
}

test("a head commit GitHub doesn't have is named with where Paws looked", async () => {
  const message = await missingHead(404);
  expect(message).toContain("could not find the head commit eeeeeeeeeeee… in acme/app");
  expect(message).toContain("local git (no mirror), GitHub (not found)");
  expect(message).toContain("may not be pushed, or the branch was force-pushed");
});

test("a GitHub error while looking up the head asks for a retry", async () => {
  const message = await missingHead(502);
  expect(message).toContain("GitHub (error: 502)");
  expect(message).toContain(COMMIT_LOOKUP_UNREACHABLE);
});

test("with a local checkout, Closeout never asks GitHub for the commit", async () => {
  const { work, head, client, calls, home } = fixture();
  useGitReader(apiReader(client));
  try {
    await decision({
      repo: work,
      base: head,
      head,
      gate: "beforePR",
      evidenceDir: join(home, "evidence"),
    });
    expect(calls.filter((path) => path.includes("/commits/"))).toEqual([]);
  } finally {
    useGitReader(null);
  }
});
