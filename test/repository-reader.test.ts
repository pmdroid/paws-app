import { candidateSize } from "../src/loop/narrow-back";
import { isTransient } from "../src/core";
import { classifyPathsRisk, candidateRiskInputs } from "../src/loop/candidate-risk";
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
import { createFakeRepositoryAccess, createRepositoryReader } from "../src/git";
import {
  COMMIT_LOOKUP_UNREACHABLE,
  decision,
  prepareReview,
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
import { runCloseoutGate } from "../src/closeout";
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
  git(work, "config", "uploadpack.allowFilter", "true");
  const access = createFakeRepositoryAccess({ "acme/app": work });
  return { work, head, access, calls: access.calls, home: join(root, "home") };
}

const MIRROR = "/paws/repos/acme/app.git";

type Access = ReturnType<typeof createFakeRepositoryAccess>;

function hostReader(access: Access, blobs?: Parameters<typeof createRepositoryReader>[0]["blobs"]) {
  return createRepositoryReader({
    locate: (repo) => (repo === MIRROR ? { access, repository: "acme/app" } : null),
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

test("a blob over the cache limit is read whole every time", async () => {
  const large = "x".repeat(GITHUB_BLOB_CACHE_MAX_BYTES + 1);
  const { work, access } = fixture({ "docs/large.txt": large });
  const sha = execFileSync("git", ["-C", work, "rev-parse", "HEAD:docs/large.txt"])
    .toString()
    .trim();
  const store = await tempStore();
  try {
    const blobs = githubBlobCache(store.db);
    for (let read = 0; read < 2; read++) {
      const git = hostReader(access, blobs);
      expect((await git.readBlob(MIRROR, sha)).ok).toBe(false);
      expect(await git.fill(MIRROR)).toBe(true);
      const result = await git.readBlob(MIRROR, sha);
      expect(result.ok && Buffer.from(result.bytes).toString()).toBe(large);
    }
    expect(await blobs.get(sha)).toBeNull();
  } finally {
    await store.close();
  }
});

test("the host reader loads the same policy as the mirror reader at the same commit", async () => {
  const { work, head, calls, access } = fixture();
  const fromMirror = await loadPolicy({ repo: work, git: createGitReader() });
  const git = hostReader(access);
  const fromApi = await loadPolicy({ repo: MIRROR, git });
  expect(fromMirror.ok).toBe(true);
  expect(fromApi).toEqual(fromMirror);
  expect(git.mainCommit(MIRROR)).toBe(head);

  calls.length = 0;
  expect(await loadCommitPolicy({ repo: MIRROR, git }, head)).toEqual(
    await loadCommitPolicy({ repo: work, git: createGitReader() }, head),
  );
  expect(calls).toEqual([]);
  expect(await loadPolicy({ repo: MIRROR, git })).toEqual(fromMirror);
  expect(calls).toEqual(["read acme/app"]);
});

test("policy blobs are kept in the database for the next reader", async () => {
  const { access } = fixture();
  const store = await tempStore();
  try {
    const blobs = githubBlobCache(store.db);
    const first = await loadPolicy({ repo: MIRROR, git: hostReader(access, blobs) });
    expect(first.ok).toBe(true);
    const put: string[] = [];
    const again = {
      get: blobs.get,
      put: async (sha: string) => {
        put.push(sha);
      },
    };
    expect(await loadPolicy({ repo: MIRROR, git: hostReader(access, again) })).toEqual(first);
    expect(put).toEqual([]);
  } finally {
    await store.close();
  }
});

test("a repository the host reader cannot locate reports origin/main as unavailable", async () => {
  const { access } = fixture();
  const loaded = await loadPolicy({ repo: "/elsewhere", git: hostReader(access) });
  expect(loaded).toMatchObject({ ok: false, source: "repo" });
});

test("a cold reader loads a review skill directory with many files", async () => {
  const extra = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [
      `.agents/skills/review/ref-${index}.md`,
      `${index}\n`,
    ]),
  );
  const { work, access } = fixture(extra);
  const fromMirror = await loadPolicy({ repo: work, git: createGitReader() });
  expect(fromMirror.ok).toBe(true);
  expect(await loadPolicy({ repo: MIRROR, git: hostReader(access) })).toEqual(fromMirror);
});

test("facade reads at a commit hydrate a cold reader", async () => {
  const { work, head, access } = fixture();
  useGitReader(hostReader(access));
  try {
    expect(await trustedKnownMain(MIRROR)).toEqual({ ok: true, commit: head });
    const root = await trustedRootFilesAt(MIRROR, head, ["AGENTS.md", "mise.toml"]);
    expect(root.ok && [...root.files.keys()]).toEqual(["AGENTS.md"]);
  } finally {
    useGitReader(null);
  }
  const git = hostReader(access);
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

async function viaHost(access: Access, main: string, head: string) {
  useGitReader(hostReader(access));
  try {
    return await trustedMergeResultPolicyError(MIRROR, main, head);
  } finally {
    useGitReader(null);
  }
}

const BROKEN = 'specVersion: "0.1"\nitems:\n  - id: test\n    kind: command\n';

test("with mirrors off, a policy file changed only on the candidate is read at the candidate head", async () => {
  const { work, access, main, candidate } = sides(
    { "src/app.ts": "export const main = 1;\n" },
    { ".agents/closeout.yaml": BROKEN },
  );
  const error = await viaHost(access, main, candidate);
  expect(error).toContain(".agents/closeout.yaml");
  expect(error).toBe(await mergeResultPolicyError(work, main, candidate));
  expect(error?.startsWith(POLICY_CHANGED_ON_BOTH_SIDES)).toBe(false);
});

test("with mirrors off, a policy file changed only on main is read at main", async () => {
  const { work, access, main, candidate } = sides(
    { ".agents/skills/review/notes.md": "Main notes.\n" },
    { "src/app.ts": "export const candidate = 1;\n" },
  );
  expect(await viaHost(access, main, candidate)).toBeUndefined();
  expect(await mergeResultPolicyError(work, main, candidate)).toBeUndefined();
});

test("with mirrors off, a policy file changed on both sides sends the item back", async () => {
  const { access, main, candidate } = sides(
    { ".agents/skills/review/notes.md": "Main notes.\n" },
    { ".agents/skills/review/notes.md": "Candidate notes.\n" },
  );
  expect(await viaHost(access, main, candidate)).toBe(
    `${POLICY_CHANGED_ON_BOTH_SIDES}: .agents/skills/review/notes.md`,
  );
});

async function changedViaHost(access: Access, base: string, head: string) {
  useGitReader(hostReader(access));
  try {
    return await trustedChangedPaths(MIRROR, base, head);
  } finally {
    useGitReader(null);
  }
}

test("with mirrors off, changed paths come from the repository's host and count a rename as both paths", async () => {
  const { work, access, head, candidate } = sides(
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
  expect(await changedViaHost(access, head, renamed)).toEqual({
    ok: true,
    paths: ["docs/new.md", "src/app.ts", "src/main.ts"],
  });
  expect(await trustedChangedPaths(work, head, renamed)).toEqual({
    ok: true,
    paths: ["docs/new.md", "src/app.ts", "src/main.ts"],
  });
  expect(await changedViaHost(access, head, candidate)).toEqual({
    ok: true,
    paths: ["docs/new.md", "src/app.ts"],
  });
});

test("with mirrors off, a change with more than 300 files is read whole", async () => {
  const many = Object.fromEntries(
    Array.from({ length: 320 }, (_, index) => [`gen/${String(index).padStart(3, "0")}.txt`, "x\n"]),
  );
  const { access, head, candidate } = sides({ "AGENTS.md": "# Main\n" }, many);
  const read = await changedViaHost(access, head, candidate);
  expect(read).toEqual({ ok: true, paths: Object.keys(many).sort() });
});

test("with mirrors off, a failed compare leaves the changed paths unavailable", async () => {
  const { access, head } = fixture();
  const read = await changedViaHost(access, head, "f".repeat(40));
  expect(read).toMatchObject({ ok: false });
  expect(!read.ok && read.message).toStartWith("changed paths are unavailable");
});

test("a repository the host reader does not locate keeps its local git diff", async () => {
  const { work, calls, access, head, candidate } = sides(
    { "AGENTS.md": "# Main\n" },
    { "src/app.ts": "local\n" },
  );
  calls.length = 0;
  useGitReader(hostReader(access));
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

test("remote preflight reads review requirements through an explicit cold reader", async () => {
  const { access, calls } = fixture();
  const result = await reviewRequirements(MIRROR, hostReader(access));
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.items.map((item) => item.id)).toEqual(["review"]);
  expect(calls).not.toEqual([]);
});

test("remote risk classification reads changed paths and both choices without a mirror", async () => {
  const {
    work,
    head: base,
    access,
  } = fixture({
    ".agents/paws.yaml": "version: 1\nmerge: { rule_files: { '.agents/**': checks } }\n",
  });
  writeFileSync(join(work, "src/app.ts"), "export const changed = true;\n");
  writeFileSync(join(work, ".agents/paws.yaml"), "version: 1\n");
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
  const input = await candidateRiskInputs(hostReader(access), MIRROR, base, head);
  const risk = await classifyPathsRisk({
    git: async () => {
      throw new Error("local Git must not run");
    },
    base,
    head,
    ...input,
    person: [],
  });
  expect(risk.tier).toBe("high");
  expect(risk.paths).toEqual([".agents/paws.yaml"]);
});

test("a GitHub outage while reading risk inputs is retried, not classified", async () => {
  const outcome = async (kind: "unavailable" | "invalid") =>
    candidateRiskInputs(
      { changedPaths: async () => ({ ok: false, stderr: "HTTP 503", kind }) } as never,
      MIRROR,
      "a".repeat(40),
      "b".repeat(40),
    ).catch((error: unknown) => error);
  expect(isTransient(await outcome("unavailable"))).toBe(true);
  expect(isTransient(await outcome("invalid"))).toBe(false);
  const failedFill = await candidateRiskInputs(
    {
      changedPaths: async () => ({ ok: true, paths: [".agents/paws.yaml"] }),
      listBlobs: async () => ({ ok: false, stderr: "not read from the repository yet" }),
      fill: async () => ({ ok: false, stderr: "HTTP 403", kind: "unavailable" }),
    } as never,
    MIRROR,
    "a".repeat(40),
    "b".repeat(40),
  ).catch((error: unknown) => error);
  expect(isTransient(failedFill)).toBe(true);
});

test("production reader locates inspection checkouts by their stored item binding", async () => {
  const { access, home, head } = fixture();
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
      createRepositoryReader({
        locate: async (path) => {
          const found = await repositoryAtPath(store.db, home, path);
          return found ? { access, repository: `${found.owner}/${found.repo}` } : null;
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

test("the host reader resolves commits that exist and no others", async () => {
  const { head, access } = fixture();
  const git = hostReader(access);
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
  const { head, access, home } = fixture();
  useGitReader(hostReader(access));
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
  const { work, access, home } = fixture();
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", work, ...args], { stdio: "pipe" })
      .toString()
      .trim();
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(work, "src/app.ts"), "export const changed = 1;\n");
  git("-c", "user.name=Acme", "-c", "user.email=acme@example.com", "commit", "-qam", "change");
  const head = git("rev-parse", "HEAD");
  useGitReader(hostReader(access));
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
  const { work, home, access, calls } = fixture();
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
  const reader = hostReader(access);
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
  expect(calls).toEqual(["read acme/app"]);
  expect(git("-C", path, "diff", "--name-only", `${resolved}..${head}`)).toBe(
    git("-C", work, "diff", "--name-only", `${base}...${head}`),
  );
  const sized = await candidateSize(runGit, path, base, head, async () => resolved);
  expect(sized).toEqual({ head, files: 1, lines: 2 });
});

async function missingHead(outage?: string) {
  const { head, access, home } = fixture();
  const missing = "e".repeat(40);
  const git = hostReader(access);
  useGitReader({
    ...git,
    resolveCommit: async (repo, rev) => {
      const { read } = access.answers;
      if (outage && rev === missing)
        access.answers.read = { state: "unavailable", message: outage };
      try {
        return await git.resolveCommit(repo, rev);
      } finally {
        access.answers.read = read;
      }
    },
  });
  const candidate = { session: "impl", model: "claude", provider: "anthropic" };
  const input = { repo: MIRROR, base: head, head: missing, gate: "beforePR" as const, candidate };
  try {
    const gate = await runCloseoutGate({
      ...{ worktree: MIRROR, taskId: "ENG-7", base: head, head: missing, candidate },
      mirror: { path: MIRROR, ref: "refs/heads/work", head: async () => missing },
      pawsHome: home,
      reviewer: { review: async () => Promise.reject(new Error("no review")) },
    });
    return {
      decided: await run({ ...input, evidenceDir: join(home, "evidence"), pawsHome: home }),
      review: await prepareReview({ ...input, itemId: "review" }),
      gate,
    };
  } finally {
    useGitReader(null);
  }
}

test("a head commit GitHub doesn't have is named with where Paws looked", async () => {
  const { decided, review, gate } = await missingHead();
  const { message } = decided;
  expect(message).toContain("could not find the head commit eeeeeeeeeeee… in acme/app");
  expect(message).toContain("local git (no mirror), GitHub (not found)");
  expect(message).toContain("may not be pushed, or the branch was force-pushed");
  for (const answer of [decided, review, gate])
    expect(answer).not.toHaveProperty("hostUnreachable");
});

test("a GitHub error while looking up the head asks for a retry", async () => {
  const { decided, review, gate } = await missingHead("GitHub answered with an error (502).");
  const { message } = decided;
  expect(message).toContain("GitHub (error: unreachable)");
  expect(message).toContain(COMMIT_LOOKUP_UNREACHABLE);
  expect(decided.hostUnreachable).toBe(true);
  expect(review).toMatchObject({ ok: false, message, hostUnreachable: true });
  expect(gate).toMatchObject({ outcome: "blocked", hostUnreachable: true });
  expect(gate.summary).toContain(COMMIT_LOOKUP_UNREACHABLE);
});

test("with a local checkout, Closeout never asks GitHub for the commit", async () => {
  const { work, head, access, calls, home } = fixture();
  useGitReader(hostReader(access));
  try {
    await decision({
      repo: work,
      base: head,
      head,
      gate: "beforePR",
      evidenceDir: join(home, "evidence"),
    });
    expect(calls).toEqual([]);
  } finally {
    useGitReader(null);
  }
});
