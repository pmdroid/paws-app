import { afterEach, describe, expect, test, spyOn } from "bun:test";
import { APICallError } from "ai";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claimNextJob, completeJob, getTaskMode, listWorkItems } from "../db";
import { tempStore } from "../../test/pglite";
import { workspaceWithRunners } from "../../test/runner-slot-fixture";
import { mockHelperModel } from "../../test/mock-helper-model";
import { createProbeCollection } from "./index";
import { collectPullSources } from "./sources";
import { distillPrompt } from "./distill";
import {
  createFakeReviewThreads,
  type FakeReviewThread,
  type GitHubClient,
  type GitHubResponse,
  type GitHubTokenProvider,
} from "../github";
const temps: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "paws-probe-collector-"));
  temps.push(dir);
  return dir;
}

const tokenProvider: GitHubTokenProvider = { mode: "token", tokenFor: async () => "test-token" };

type FakePull = {
  number: number;
  title: string;
  mergedAt: string | null;
  updatedAt: string;
  mergeCommitSha?: string;
  comments?: { author: string; body: string }[];
  threads?: FakeReviewThread[];
};

/** GitHub REST pulls and issue comments plus the review threads GraphQL query, per pull. */
function fakeGitHubClient(pulls: FakePull[]): GitHubClient & { paths: string[] } {
  const threads = new Map(
    pulls.map((pull) => [pull.number, createFakeReviewThreads(pull.threads ?? [])]),
  );
  const url = (number: number) => `https://github.com/acme/widgets/pull/${number}`;
  const paths: string[] = [];
  return {
    paths,
    async request({ method, path, body }): Promise<GitHubResponse> {
      paths.push(`${method} ${path}`);
      if (method === "GET" && path.startsWith("/repos/acme/widgets/pulls?"))
        return {
          status: 200,
          body: path.includes("page=1")
            ? pulls.map((pull) => ({
                number: pull.number,
                title: pull.title,
                html_url: url(pull.number),
                merged_at: pull.mergedAt,
                updated_at: pull.updatedAt,
                merge_commit_sha: pull.mergeCommitSha ?? null,
              }))
            : [],
        };
      const comments = /^\/repos\/acme\/widgets\/issues\/(\d+)\/comments/.exec(path);
      if (method === "GET" && comments) {
        const pull = pulls.find((entry) => entry.number === Number(comments[1]));
        return {
          status: 200,
          body: (pull?.comments ?? []).map((comment, index) => ({
            body: comment.body,
            user: { login: comment.author },
            html_url: `${url(pull!.number)}#issuecomment-${pull!.number}0${index}`,
            created_at: pull!.updatedAt,
          })),
        };
      }
      if (method === "POST" && path === "/graphql") {
        const number = (body as { variables?: { number?: number } }).variables?.number;
        const answer = threads.get(number ?? -1)?.respond({ method, path, body });
        if (answer) return answer;
      }
      return { status: 404, body: { message: "Not Found" } };
    },
  };
}

describe("collecting pull request comments", () => {
  test("reads resolved and unresolved review threads and top-level comments from merged pull requests", async () => {
    const client = fakeGitHubClient([
      {
        number: 12,
        title: "Edit the first migration",
        mergedAt: "2026-10-20T10:00:00Z",
        updatedAt: "2026-10-20T10:00:00Z",
        comments: [{ author: "ana", body: "Shipped migrations must never change." }],
        threads: [
          {
            resolved: true,
            path: "migrations/001.sql",
            line: 3,
            comments: [
              {
                author: "ben",
                body: "Add a new migration instead of editing this one.",
                url: "https://github.com/acme/widgets/pull/12#discussion_r1",
              },
              { author: "cy", body: "Done." },
            ],
          },
          {
            resolved: false,
            path: "src/api.ts",
            comments: [
              {
                author: "ana",
                body: "Never remove a field from the API.",
                url: "https://github.com/acme/widgets/pull/12#discussion_r2",
              },
            ],
          },
        ],
      },
      {
        number: 13,
        title: "Closed without merging",
        mergedAt: null,
        updatedAt: "2026-10-21T10:00:00Z",
        comments: [{ author: "ana", body: "Not merged, not a rule." }],
      },
      {
        number: 5,
        title: "Too old",
        mergedAt: "2026-06-01T10:00:00Z",
        updatedAt: "2026-06-01T10:00:00Z",
        comments: [{ author: "ana", body: "Older than the window." }],
      },
    ]);
    const collected = await collectPullSources({
      client,
      tokenProvider,
      owner: "acme",
      repo: "widgets",
      since: new Date("2026-07-29T12:00:00Z"),
    });
    expect(collected.pulls.map((pull) => pull.number)).toEqual([12]);
    expect(collected.sources.map(({ kind, url, title }) => ({ kind, url, title }))).toEqual([
      {
        kind: "pull_comment",
        url: "https://github.com/acme/widgets/pull/12#issuecomment-1200",
        title: "#12 Edit the first migration: comment by ana",
      },
      {
        kind: "review_thread",
        url: "https://github.com/acme/widgets/pull/12#discussion_r1",
        title: "#12 Edit the first migration: review thread on migrations/001.sql:3, resolved",
      },
      {
        kind: "review_thread",
        url: "https://github.com/acme/widgets/pull/12#discussion_r2",
        title: "#12 Edit the first migration: review thread on src/api.ts, unresolved",
      },
    ]);
    expect(collected.sources[1]!.text).toBe(
      "ben: Add a new migration instead of editing this one.\n\ncy: Done.",
    );
    expect(client.paths.some((path) => path.includes("/issues/13/"))).toBe(false);
  });
});

function sh(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/**
 * A repository whose AGENTS.md says shipped migrations never change, a commit that broke
 * that rule, and the commit that fixed it on main.
 */
function fixtureRepository(): { path: string; broke: string; main: string } {
  const path = tempDir();
  sh(path, "init", "-q", "-b", "main");
  write(
    path,
    "AGENTS.md",
    "# Widgets\n\nShipped migration files under migrations/ never change.\nKeep the changelog friendly.\n",
  );
  write(path, "CLAUDE.md", "Second document");
  write(path, "migrations/001.sql", "CREATE TABLE widget (id TEXT);\n");
  sh(path, "add", ".");
  sh(path, "commit", "-q", "-m", "init");
  write(path, "migrations/001.sql", "CREATE TABLE widget (id TEXT, name TEXT);\n");
  sh(path, "commit", "-q", "-am", "edit the first migration");
  const broke = sh(path, "rev-parse", "HEAD");
  write(path, "migrations/001.sql", "CREATE TABLE widget (id TEXT);\n");
  write(path, "migrations/002.sql", "ALTER TABLE widget ADD name TEXT;\n");
  sh(path, "add", ".");
  sh(path, "commit", "-q", "-m", "move the change to a new migration");
  return { path, broke, main: sh(path, "rev-parse", "HEAD") };
}

test("distillation leaves out whole sources past the prompt budget", () => {
  const source = { kind: "doc" as const, id: "S1", url: "", title: "", text: "a".repeat(200000) };
  const { prompt, omitted } = distillPrompt("acme/widgets", [source, { ...source, id: "S2" }]);
  expect(prompt.length).toBeLessThanOrEqual(400000);
  expect(omitted).toBe(1);
  expect(prompt).not.toContain("## S2");
});

test("an admin keeps two supported rules as one code task without a runner", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  const repository = "acme/widgets";
  const { workspace, userId } = await workspaceWithRunners(db, repository);
  const actor = { workspaceId: workspace.id, userId, repository };
  const fixture = fixtureRepository();
  const { host, enable, answers, prompts } = mockHelperModel(db, workspace.id);
  spyOn(host.model, "doGenerate").mockRejectedValueOnce(
    new APICallError({
      statusCode: 400,
      message: "context_length_exceeded",
      url: "https://example.invalid",
      requestBodyValues: {},
    }),
  );
  const { start, run } = createProbeCollection({
    ...host,
    pawsRoot: tempDir(),
    locate: () => ({
      repository: { owner: "acme", repo: "widgets", remoteUrl: fixture.path },
      github: { client: fakeGitHubClient([]), tokenProvider },
    }),
  });
  expect((await start({ ...actor, repository: "private/example" })).status).toBe(403);
  expect((await start(actor)).status).toBe(409);
  await enable();
  const rule = {
    id: "immutable",
    summary: "Never edit migrations",
    sources: [{ source: "S1", line: 3 }],
    decidable: true,
    breaks: [{ commit: fixture.broke }],
  };
  answers.push(
    JSON.stringify({
      candidates: [
        rule,
        { ...rule, id: "changelog", summary: "Update changelog" },
        { ...rule, id: "invented", sources: [{ source: "S2" }] },
      ],
    }),
  );
  expect((await start(actor)).status).toBe(202);
  const job = (await claimNextJob(db))!;
  await run(job.payload, new AbortController().signal);
  await completeJob(db, job);
  expect(prompts[0]).toContain("Shipped migration");
  const read = () => start({ ...actor, action: "read" });
  const saved = await read();
  const { collection } = saved.body as { collection: { id: string; candidates: unknown[] } };
  expect(collection).toMatchObject({ omitted: 1 });
  expect(prompts[0]).not.toContain("Second document");
  expect(collection.candidates).toHaveLength(2);
  const keep = (...ids: string[]) =>
    start({ ...actor, action: "keep", id: collection.id, keep: ids });
  expect((await keep("invented")).status).toBe(400);
  expect((await keep()).status).toBe(200);
  expect(await listWorkItems(db)).toHaveLength(0);
  expect((await keep("immutable", "changelog")).status).toBe(200);
  expect((await keep("changelog", "immutable")).status).toBe(200);
  const items = await listWorkItems(db);
  expect(items).toHaveLength(1);
  expect(await getTaskMode(db, items[0]!.id)).toBe("code");
  for (const part of [
    rule.summary,
    "Update changelog",
    fixture.broke,
    "AGENTS.md#L3",
    "--base",
    "--head",
    "--repo",
    "main",
  ])
    expect(items[0]!.brief?.issue.description).toContain(part);
  expect(await read()).toEqual(saved);
});
