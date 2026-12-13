import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLOSEOUT_POLICY_REFRESH,
  JobLoop,
  OutboxDispatcher,
  getWorkItemSteps,
  insertQueuedItem,
  saveCloseoutPolicySummarySteps,
  type Db,
} from "../src/db";
import { mirrorPath } from "../src/acp";
import { createFakeGitReader } from "../src/closeout-spec";
import { createGitHubGitReader, type GitHubClient } from "../src/github";
import { Orchestrator, refreshCloseoutPolicySummary } from "../src/loop";
import { CLOSEOUT_SUMMARY_PATH, handleCloseoutSummaryRequest } from "../src/settings";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";
import { tempStore } from "./pglite";

let db: Db;
let close: () => Promise<void>;
let home: string;

const COMMAND = (id: string, extra = "") =>
  `  - id: ${id}\n    kind: command\n    gate: beforePR\n    exec: ["bun", "test"]\n    timeoutSeconds: 60\n${extra}`;

const WITH_RERUN = `specVersion: "0.1"
rerun:
  conflict:
    run: [lint]
    reviews: false
  ci:
    run: failed
items:
${COMMAND("lint", '    ci: "lint"\n')}${COMMAND("test", "    select:\n      runner: bun\n      always: [test/a.test.ts]\n      full_on: [bun.lock]\n      max_selected: 120\n")}`;

const PLAIN = `specVersion: "0.1"\nitems:\n${COMMAND("test", '    since: ["bun", "test", "{since}"]\n')}`;

function git(dir: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

function source(name: string, policy: string) {
  const path = join(home, name);
  git(home, "init", "-q", "-b", "main", path);
  mkdirSync(join(path, ".agents"));
  return { path, commit: changePolicy(path, policy) };
}

function changePolicy(path: string, policy: string) {
  writeFileSync(join(path, ".agents", "closeout.yaml"), policy);
  git(path, "add", ".");
  git(path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "policy");
  return git(path, "rev-parse", "HEAD");
}

beforeEach(async () => {
  ({ db, close } = await tempStore());
  home = mkdtempSync(join(tmpdir(), "paws-summary-home-"));
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws", linearOrganizationId: "org", name: "Workspace", createdAt: 1 }),
  );
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceRepository).values(
      ["acme/web", "acme/api", "acme/bad", "acme/new"].map((repository) => ({
        workspaceId: "ws",
        repository,
        teamId: "t",
      })),
    ),
  );
});

afterEach(async () => {
  await close();
  rmSync(home, { recursive: true, force: true });
});

function call(role?: string, now = 1000) {
  return handleCloseoutSummaryRequest(new Request(`http://127.0.0.1${CLOSEOUT_SUMMARY_PATH}`), {
    store: db,
    workspaceId: "ws",
    now: () => now,
    ...(role ? { role } : {}),
  }) as Promise<Response>;
}

test("work-time policy reads persist their commit and summaries survive losing the mirrors", async () => {
  const api = source("api", WITH_RERUN);
  const bad = source("bad", 'specVersion: "0.1"\nitems: nope\n');
  const web = source("web", PLAIN);
  await seed(db, (q) =>
    q.orm.insert(q.t.linearSession).values({
      sessionId: "session",
      organizationId: "org",
      createdAt: 0,
    }),
  );
  await insertQueuedItem(db, { id: "item", sessionKey: "session", title: "Policy read", now: 0 });
  const item = await db.run((q) => getWorkItemSteps(q, "item"));
  let now = 1000;
  const orchestrator = new Orchestrator({
    store: db,
    jobs: new JobLoop(db, { now: () => now, mono: () => now }),
    outbox: new OutboxDispatcher(db, { now: () => now, mono: () => now }),
    pawsRoot: home,
    clock: { now: () => now, mono: () => now },
  });
  const binding = { owner: "acme", repo: "api", remoteUrl: api.path };
  await orchestrator["readRepositoryMainPolicy"](binding, item!);
  const newest = changePolicy(api.path, WITH_RERUN.replace('ci: "lint"', 'ci: "lint*"'));
  now++;
  await orchestrator["readRepositoryMainPolicy"](binding, item!);
  await db.run((q) =>
    saveCloseoutPolicySummarySteps(q, {
      workspaceId: "ws",
      repository: "acme/api",
      commit: api.commit,
      readAt: 1000,
      summary: { ok: false, commit: api.commit, message: "older observation" },
    }),
  );
  git(api.path, "reset", "--hard", api.commit);
  now++;
  await orchestrator["readRepositoryMainPolicy"](binding, item!);
  await orchestrator["readRepositoryMainPolicy"](
    { ...binding, repo: "bad", remoteUrl: bad.path },
    item!,
  );
  await orchestrator["readRepositoryMainPolicy"](
    { ...binding, repo: "web", remoteUrl: web.path },
    item!,
  );
  rmSync(join(home, "repos"), { recursive: true });
  const response = await call("admin");
  expect(response.status).toBe(200);
  const { repositories } = (await response.json()) as { repositories: Record<string, unknown>[] };
  expect(repositories.map((entry) => entry.repository)).toEqual([
    "acme/api",
    "acme/bad",
    "acme/new",
    "acme/web",
  ]);
  expect(repositories[0]).toEqual({
    repository: "acme/api",
    commit: newest,
    readAt: now,
    rerun: { conflict: { run: ["lint"], reviews: false }, ci: { run: "failed" } },
    checks: [
      { id: "lint", ci: "lint*" },
      {
        id: "test",
        select: {
          runner: "bun",
          always: ["test/a.test.ts"],
          full_on: ["bun.lock"],
          max_selected: 120,
        },
      },
    ],
  });
  expect(repositories[1]).toMatchObject({
    repository: "acme/bad",
    commit: bad.commit,
    readAt: now,
  });
  expect(repositories[1]!.error).toContain("/items");
  expect(repositories[2]).toEqual({
    repository: "acme/new",
    readAt: 1000,
    error: "Paws hasn't fetched this repository yet",
  });
  expect(repositories[3]).toEqual({
    repository: "acme/web",
    commit: web.commit,
    readAt: now,
    rerun: null,
    checks: [{ id: "test", since: ["bun", "test", "{since}"] }],
  });
  await call("admin", 2000);
  const queued = await db.run((q) => q.all(q.orm.select().from(q.t.job)));
  expect(queued.map((job) => job.queue)).toEqual([CLOSEOUT_POLICY_REFRESH]);
});

test("refreshes the stalest repository per run and skips fresh rows", async () => {
  const now = 24 * 60 * 60_000;
  const names = ["api", "bad", "new", "web"];
  const paths = new Map(
    names.filter((repo) => repo !== "bad").map((repo) => [repo, source(repo, PLAIN).path]),
  );
  for (const [repo, readAt] of [
    ["api", 2],
    ["bad", 1],
    ["web", now],
  ] as const)
    await db.run((q) =>
      saveCloseoutPolicySummarySteps(q, {
        workspaceId: "ws",
        repository: `acme/${repo}`,
        readAt,
        summary: { ok: false, message: "seeded" },
      }),
    );
  const seen: string[] = [];
  const refresh = () =>
    refreshCloseoutPolicySummary({
      store: db,
      pawsRoot: home,
      mirrors: true,
      github: () => createFakeGitReader(),
      now,
      signal: new AbortController().signal,
      repositoryToken: async () => {
        throw new Error("Only local Git is expected");
      },
      resolveRepository(name) {
        seen.push(name);
        const [owner, repo] = name.split("/") as [string, string];
        return { owner, repo, remoteUrl: paths.get(repo) ?? join(home, "missing") };
      },
    });
  expect(await refresh()).toBe(true);
  expect(await refresh()).toBe(true);
  expect(await refresh()).toBe(true);
  expect(await refresh()).toBe(false);
  expect(seen).toEqual(["acme/new", "acme/bad", "acme/api"]);
  const { repositories } = (await (await call("admin", now)).json()) as {
    repositories: Record<string, unknown>[];
  };
  expect(repositories[1]!.error).toContain("could not refresh");
  expect(repositories[0]!.checks).toHaveLength(1);
});

function githubServing(policy: string, fail = false, hold?: Promise<void>) {
  const main = "c".repeat(40);
  const blob = createHash("sha1")
    .update(`blob ${Buffer.byteLength(policy)}\0${policy}`)
    .digest("hex");
  const calls: string[] = [];
  const client: GitHubClient = {
    async request({ method, path }) {
      calls.push(`${method} ${path}`);
      await hold;
      const route = path.replace("/repos/acme/api", "");
      if (fail) return { status: 503, body: { message: "Service Unavailable" } };
      if (route === "/git/ref/heads/main")
        return { status: 200, body: { object: { sha: main, type: "commit" } } };
      if (route === `/git/trees/${main}?recursive=1`)
        return {
          status: 200,
          body: {
            truncated: false,
            tree: [{ path: ".agents/closeout.yaml", mode: "100644", type: "blob", sha: blob }],
          },
        };
      if (route === `/git/blobs/${blob}`)
        return {
          status: 200,
          body: { encoding: "base64", content: Buffer.from(policy).toString("base64") },
        };
      return { status: 404, body: { message: "Not Found" } };
    },
  };
  const mirror = mirrorPath(home, "acme", "api");
  const scopes: string[] = [];
  const github = (
    repository: { owner: string; repo: string },
    workspaceId: string,
    signal: AbortSignal,
  ) => {
    scopes.push(`${workspaceId}:${repository.owner}/${repository.repo}`);
    return createGitHubGitReader({
      signal,
      locate: (path) =>
        path === mirror
          ? {
              client,
              owner: repository.owner,
              repo: repository.repo,
              tokenProvider: { mode: "app" as const, tokenFor: async () => "t" },
            }
          : null,
    });
  };
  return { main, calls, github, scopes };
}

const MIRRORS_OFF_NOW = 24 * 60 * 60_000;

async function seedOtherRepositories() {
  for (const repo of ["bad", "new", "web"])
    await db.run((q) =>
      saveCloseoutPolicySummarySteps(q, {
        workspaceId: "ws",
        repository: `acme/${repo}`,
        readAt: MIRRORS_OFF_NOW,
        summary: { ok: false, message: "seeded" },
      }),
    );
}

function refreshMirrorsOff(
  github: ReturnType<typeof githubServing>["github"],
  signal = new AbortController().signal,
) {
  return refreshCloseoutPolicySummary({
    store: db,
    pawsRoot: home,
    mirrors: false,
    github,
    now: MIRRORS_OFF_NOW,
    signal,
    repositoryToken: async () => {
      throw new Error("Mirrors are off");
    },
    resolveRepository: (name) => {
      const [owner, repo] = name.split("/") as [string, string];
      return { owner, repo, remoteUrl: join(home, "missing") };
    },
  });
}

async function refreshWithMirrorsOff(github: ReturnType<typeof githubServing>["github"]) {
  await seedOtherRepositories();
  expect(await refreshMirrorsOff(github)).toBe(true);
  expect(existsSync(join(home, "repos"))).toBe(false);
  const { repositories } = (await (await call("admin", MIRRORS_OFF_NOW)).json()) as {
    repositories: Record<string, unknown>[];
  };
  return repositories.find((entry) => entry.repository === "acme/api")!;
}

test("with mirrors off, the refresh reads main's policy from GitHub without a mirror", async () => {
  const served = githubServing(PLAIN);
  expect(await refreshWithMirrorsOff(served.github)).toEqual({
    repository: "acme/api",
    commit: served.main,
    readAt: 24 * 60 * 60_000,
    rerun: null,
    checks: [{ id: "test", since: ["bun", "test", "{since}"] }],
  });
  expect(served.calls[0]).toBe("GET /repos/acme/api/git/ref/heads/main");
  expect(served.scopes).toEqual(["ws:acme/api"]);
});

test("with mirrors off, an aborted refresh saves no summary", async () => {
  let release!: () => void;
  const served = githubServing(PLAIN, false, new Promise<void>((resolve) => (release = resolve)));
  await seedOtherRepositories();
  const abort = new AbortController();
  const refresh = refreshMirrorsOff(served.github, abort.signal);
  await waitFor(() => served.calls.length > 0);
  abort.abort();
  release();
  await expect(refresh).rejects.toThrow();
  const { repositories } = (await (await call("admin", MIRRORS_OFF_NOW)).json()) as {
    repositories: Record<string, unknown>[];
  };
  expect(repositories.find((entry) => entry.repository === "acme/api")?.commit).toBeUndefined();
  expect(existsSync(join(home, "repos"))).toBe(false);
});

test("with mirrors off, a GitHub failure records the refresh failure without a mirror", async () => {
  const served = githubServing(PLAIN, true);
  const summary = await refreshWithMirrorsOff(served.github);
  expect(summary.error).toContain("could not refresh");
  expect(summary.commit).toBeUndefined();
  expect(served.calls.length).toBeGreaterThan(0);
});

test("non-admins get 403", async () => {
  expect((await call("member")).status).toBe(403);
});
