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
  createFakeCodeHost,
  type Change,
  type ChangeComment,
  type HostThread,
  type MergedChange,
} from "../plugins";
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

const url = (number: number) => `https://code.example/acme/widgets/changes/${number}`;
const change = (number: number) => ({ repository: "acme/widgets", number });
const DAY = 86_400_000;

function comment(
  id: string,
  login: string | null,
  body: string,
  kind: ChangeComment["kind"] = "conversation",
): ChangeComment {
  const author = login === null ? null : { login, bot: false };
  return { id, kind, author, body, url: `https://code.example/comments/${id}`, createdAt: 0 };
}

function thread(more: Partial<HostThread>): HostThread {
  return {
    id: "t",
    path: "a.ts",
    line: null,
    resolved: false,
    outdated: false,
    comments: [],
    ...more,
  };
}

type FakeMerge = {
  number: number;
  title: string;
  mergedAt: number;
  mergeCommit?: string;
  comments?: ChangeComment[];
  threads?: HostThread[];
};

function probeHost(merges: FakeMerge[], mostListed = 100) {
  const { plugin, context, connection } = createFakeCodeHost();
  const { changes } = plugin.host(context, connection);
  const windows: number[] = [];
  const find = (number: number) => merges.find((merge) => merge.number === number)!;
  const host = {
    changes: {
      ...changes,
      async read(ref: { number: number }) {
        const { title, mergeCommit = null } = find(ref.number);
        const end = { branch: "main", commit: "c".repeat(40) };
        const value: Change = {
          ref: change(ref.number),
          url: url(ref.number),
          title,
          body: "",
          state: "merged",
          author: null,
          head: end,
          base: end,
          mergeCommit,
          createdAt: 0,
        };
        return { state: "ready" as const, value };
      },
      async comments(ref: { number: number }) {
        return { state: "ready" as const, value: find(ref.number).comments ?? [] };
      },
    },
    async mergedSince(_repository: string, since: number) {
      windows.push(Math.round((Date.now() - since) / DAY));
      const listed = merges.filter(({ mergedAt }) => mergedAt >= since);
      if (listed.length > mostListed)
        return { known: false as const, reason: "The host didn't show all merged changes." };
      const value: MergedChange[] = listed.map(({ number, title, mergedAt }) => ({
        change: change(number),
        title,
        url: url(number),
        mergedAt,
      }));
      return { known: true as const, value };
    },
    threads: {
      list: async (ref: { number: number }) => ({
        known: true as const,
        value: find(ref.number).threads ?? [],
      }),
      reply: async () => ({ state: "refused" as const, message: "unused" }),
      resolve: async () => ({ state: "refused" as const, message: "unused" }),
    },
  };
  return { host, windows };
}

describe("collecting comments of merged changes", () => {
  const merges = (): FakeMerge[] => [
    {
      number: 12,
      title: "Edit the first migration",
      mergedAt: Date.now() - 3 * DAY,
      comments: [
        comment("c1", "ana", "Shipped migrations must never change."),
        comment("c2", "ana", "Looks good", "review"),
        comment("c3", "ana", " "),
      ],
      threads: [
        thread({
          resolved: true,
          path: "migrations/001.sql",
          line: 3,
          comments: [
            comment("r1", "ben", "Add a new migration instead of editing this one.", "inline"),
            comment("r2", null, "Done.", "inline"),
          ],
        }),
        thread({
          path: "src/api.ts",
          comments: [comment("r3", "ana", "Never remove a field from the API.", "inline")],
        }),
      ],
    },
    { number: 5, title: "Too old", mergedAt: Date.now() - 100 * DAY },
  ];
  const since = () => new Date(Date.now() - 90 * DAY);

  test("reads resolved and unresolved review threads and top-level comments", async () => {
    const { host } = probeHost(merges());
    const collected = await collectPullSources({
      host,
      repository: "acme/widgets",
      since: since(),
    });
    expect(collected.pulls.map((pull) => pull.change.number)).toEqual([12]);
    expect(collected.sources.map((source) => ({ ...source, text: undefined }))).toEqual([
      {
        kind: "pull_comment",
        url: "https://code.example/comments/c1",
        title: "#12 Edit the first migration: comment by ana",
        text: undefined,
        pull: 12,
      },
      {
        kind: "review_thread",
        url: "https://code.example/comments/r1",
        title: "#12 Edit the first migration: review thread on migrations/001.sql:3, resolved",
        text: undefined,
        pull: 12,
      },
      {
        kind: "review_thread",
        url: "https://code.example/comments/r3",
        title: "#12 Edit the first migration: review thread on src/api.ts, unresolved",
        text: undefined,
        pull: 12,
      },
    ] as never);
    expect(collected.sources[1]!.text).toBe(
      "ben: Add a new migration instead of editing this one.\n\nunknown: Done.",
    );
  });

  test("a host without merge history or threads gives no comments, and no error", async () => {
    const { changes } = probeHost(merges()).host;
    expect(
      await collectPullSources({ host: { changes }, repository: "acme/widgets", since: since() }),
    ).toEqual({ pulls: [], sources: [] });
  });

  test("a repository with too many merges gives its newest ones", async () => {
    const many = [3, 20, 40, 80].map((days, i) => ({
      number: i + 1,
      title: `Change ${i + 1}`,
      mergedAt: Date.now() - days * DAY,
    }));
    const { host, windows } = probeHost(many, 2);
    const { pulls } = await collectPullSources({
      host,
      repository: "acme/widgets",
      since: since(),
    });
    expect(pulls.map((pull) => pull.change.number)).toEqual([1, 2]);
    expect(windows).toEqual([90, 45, 23]);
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
      codeHost: probeHost([
        {
          number: 12,
          title: "Edit the first migration",
          mergedAt: Date.now() - DAY,
          mergeCommit: fixture.broke,
        },
      ]).host,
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
        { ...rule, id: "changelog", summary: "Update changelog", breaks: [{ pull: 12 }] },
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
  expect(collection.candidates).toMatchObject([rule, rule].map(({ breaks }) => ({ breaks })));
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
