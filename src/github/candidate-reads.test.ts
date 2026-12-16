import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
  gitHubCommitPatchIds,
  readGitHubCandidateRange,
  readGitHubCandidateTopology,
  readGitHubChangedPathsAtHead,
  sameGitHubCandidatePatch,
  validateGitHubCandidateAttribution,
} from "./candidate-reads";
import { remoteMemberCommit } from "./pull-head";
import type { GitHubClient } from "./types";

const base = "a".repeat(40);
const before = "b".repeat(40);
const after = "c".repeat(40);
const bot = { appId: "1", id: 123, login: "paws[bot]" };
const identity = { name: "paws[bot]", email: "123+paws[bot]@users.noreply.github.com" };
const policy = { bot, credit: null };

function fixture(bodies: unknown[]) {
  const calls: string[] = [];
  const client: GitHubClient = {
    async request(input) {
      calls.push(input.accept ? `${input.path} ${input.accept}` : input.path);
      return { status: 200, body: bodies.shift() };
    },
  };
  return {
    calls,
    repository: {
      owner: "acme",
      repo: "widgets",
      client,
      tokenProvider: { mode: "token" as const, tokenFor: async () => "fake-token" },
    },
  };
}

test("API attribution validates every candidate commit and rejects foreign authors", async () => {
  const comparison = (author: typeof identity) => ({
    status: "ahead",
    total_commits: 1,
    commits: [{ commit: { author, committer: identity, message: "Fix widgets" } }],
  });
  const good = fixture([comparison(identity)]);
  await validateGitHubCandidateAttribution(good.repository, base, before, { bot, credit: null });
  const bad = fixture([comparison({ name: "Other", email: "other@example.com" })]);
  await expect(
    validateGitHubCandidateAttribution(bad.repository, base, before, { bot, credit: null }),
  ).rejects.toThrow("attribution rejected");
});

test("API attribution skips adopted commits by patch-id, even after a rebase moved their hunks", async () => {
  const person = { name: "Rita", email: "rita@example.com" };
  const diff = (line: number, mode = "") =>
    `diff --git a/notes b/notes\n${mode}index 1111111..2222222 100644\n--- a/notes\n+++ b/notes\n@@ -${line},2 +${line},2 @@\n shelf\n-a\n+b\n`;
  const commit = (body: string, parents = [base]) => [
    { parents: parents.map((sha) => ({ sha })) },
    body,
  ];
  const adopted = fixture(commit(diff(1)));
  const ids = await gitHubCommitPatchIds(adopted.repository, [before]);
  expect(ids).toHaveLength(1);
  expect(adopted.calls).toEqual([
    `/repos/acme/widgets/commits/${before}?per_page=1`,
    `/repos/acme/widgets/commits/${before} diff`,
  ]);
  const range = (...authors: (typeof identity)[]) => ({
    status: "ahead",
    total_commits: authors.length,
    commits: authors.map((author, index) => ({
      sha: [after, before][index],
      commit: { author, committer: author, message: "Work" },
    })),
  });
  const rebased = fixture([range(person, identity), ...commit(diff(9)), ...commit(diff(1), [])]);
  await validateGitHubCandidateAttribution(rebased.repository, base, after, policy, undefined, ids);
  const rejected = async (bodies: unknown[], skip = ids) =>
    expect(
      validateGitHubCandidateAttribution(
        fixture(bodies).repository,
        base,
        after,
        policy,
        undefined,
        skip,
      ),
    ).rejects.toThrow("attribution rejected");
  await rejected([range(person), ...commit(diff(1).replace("+b", "+c"))]);
  await rejected([range(person), ...commit(diff(1, "old mode 100644\nnew mode 100755\n"))]);
  await rejected([range(person), ...commit(diff(1), [base, before])]);
  await rejected([range(person), { parents: [{ sha: base }] }, ""]);
  await rejected([range(identity, person)], []);
});

test("API attribution skips commits on trusted main, and checks them when main can't be read", async () => {
  const person = { name: "Pascal", email: "434505+pmdroid@users.noreply.github.com" };
  const commits = [person, identity].map((author, index) => ({
    sha: [before, after][index],
    commit: { author, committer: author, message: "Work" },
  }));
  const range = { status: "ahead", total_commits: 2, commits };
  const main = "d".repeat(40);
  const validate = (mainPage: unknown) =>
    validateGitHubCandidateAttribution(
      fixture([range, mainPage]).repository,
      base,
      after,
      policy,
      undefined,
      [],
      main,
    );
  await validate({ commits: [{ sha: before }] });
  await expect(validate(null)).rejects.toThrow("attribution rejected");
});

test("API attribution fails closed on incomplete commit pagination", async () => {
  const fake = fixture([{ status: "ahead", total_commits: 1, commits: [] }]);
  await expect(
    validateGitHubCandidateAttribution(fake.repository, base, before, { bot, credit: null }),
  ).rejects.toThrow("incomplete candidate range");
});

test("API patch comparison allows offset changes only when changed file contents match", async () => {
  const files = (patch: string) => ({
    files: [{ filename: "widgets", status: "modified", patch }],
  });
  const same = fixture([
    files("@@ -1,3 +1,3 @@\n shelf\n-old\n+new\n end"),
    files("@@ -3,3 +3,3 @@\n shelf\n-old\n+new\n end"),
    { tree: [{ type: "blob", path: "widgets", mode: "100644", sha: before }] },
    { tree: [{ type: "blob", path: "widgets", mode: "100644", sha: before }] },
  ]);
  expect(await sameGitHubCandidatePatch(same.repository, before, after, base)).toBe(true);
  const changed = fixture([files("-old\n+new"), files("-old\n+different")]);
  expect(await sameGitHubCandidatePatch(changed.repository, before, after, base)).toBe(false);
  const binary = fixture([{ files: [{ filename: "image.png" }] }, files("+new")]);
  expect(await sameGitHubCandidatePatch(binary.repository, before, after, base)).toBe(false);
});

test("stored candidate paths at head omit removals and rename sources", async () => {
  const file = (filename: string, status: string) => ({ filename, status });
  const compare = (files: unknown[]) => ({ merge_base_commit: { sha: base }, files });
  const changed = fixture([
    compare([
      file("deleted", "removed"),
      file("edited", "modified"),
      { ...file("renamed", "renamed"), previous_filename: "old-name" },
    ]),
  ]);
  expect(await readGitHubChangedPathsAtHead(changed.repository, base, after)).toEqual([
    "edited",
    "renamed",
  ]);

  const entry = (path: string, sha: string) => ({ type: "blob", mode: "100644", path, sha });
  const capped = fixture([
    compare(Array.from({ length: 300 }, (_, i) => file(String(i), "modified"))),
    { tree: [entry("deleted", before), entry("edited", before)] },
    { tree: [entry("added", after), entry("edited", after)] },
  ]);
  expect(await readGitHubChangedPathsAtHead(capped.repository, base, after)).toEqual([
    "added",
    "edited",
  ]);
});

test("stored candidate summaries come from compare without a mirror", async () => {
  const fake = fixture([{ merge_base_commit: { sha: base }, ahead_by: 2 }]);
  expect(await readGitHubCandidateRange(fake.repository, before)).toEqual({
    head: before,
    base,
    commits: 2,
  });
  expect(fake.calls).toEqual([`/repos/acme/widgets/compare/main...${before}?per_page=1`]);
  const invalid = fixture([{ merge_base_commit: { sha: base } }]);
  await expect(readGitHubCandidateRange(invalid.repository, before)).rejects.toThrow(
    "incomplete candidate range",
  );
});

test("identical repeated contexts cannot carry approval to a different occurrence", async () => {
  const files = (line: number) => ({
    files: [
      {
        filename: "widgets",
        status: "modified",
        patch: `@@ -${line},3 +${line},3 @@\n shelf\n-old\n+new\n end`,
      },
    ],
  });
  const block = "shelf\nold\nend\n";
  const blob = (content: string) =>
    createHash("sha1")
      .update(`blob ${Buffer.byteLength(content)}\0${content}`)
      .digest("hex");
  const first = blob(block.replace("old", "new") + block);
  const second = blob(block + block.replace("old", "new"));
  const fake = fixture([
    files(1),
    files(8),
    { tree: [{ type: "blob", path: "widgets", mode: "100644", sha: first }] },
    { tree: [{ type: "blob", path: "widgets", mode: "100644", sha: second }] },
  ]);
  expect(await sameGitHubCandidatePatch(fake.repository, before, after, base)).toBe(false);
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function updatedBranch() {
  const dir = mkdtempSync(join(tmpdir(), "paws-candidate-merge-"));
  roots.push(dir);
  const person = { name: "Pascal", email: "434505+pmdroid@users.noreply.github.com" };
  const run = (args: string[], who = person) =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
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
  const commit = (file: string, text: string, who = person) => {
    writeFileSync(join(dir, file), text);
    run(["add", "."], who);
    run(["commit", "-qm", text], who);
    return run(["rev-parse", "HEAD"]);
  };
  run(["init", "-q", "-b", "main"]);
  const start = commit("base.txt", "Base");
  run(["checkout", "-q", "-b", "paws/item"]);
  const work = commit("item.txt", "The item's own work", identity);
  run(["checkout", "-q", "main"]);
  const main = commit("main.txt", "Main moved");
  run(["checkout", "-q", "-b", "side", start]);
  commit("side.txt", "Side work", identity);
  run(["checkout", "-q", "paws/item"]);
  const merge = (other: string) => {
    run(["reset", "-q", "--hard", work]);
    run(["merge", "-q", "--no-ff", "--no-edit", other]);
    return run(["rev-parse", "HEAD"]);
  };
  const entry = (sha: string) => {
    const [author, email, parents, tree] = run([
      "show",
      "-s",
      "--format=%an%n%ae%n%P%n%T",
      sha,
    ]).split("\n");
    const who = { name: author, email };
    return {
      sha,
      parents: parents!.split(" ").map((parent) => ({ sha: parent })),
      commit: { author: who, committer: who, message: "Work", tree: { sha: tree } },
    };
  };
  const validate = (head: string, mirror = join(dir, ".git")) => {
    const commits = run(["rev-list", "--reverse", head, `^${start}`])
      .split("\n")
      .map(entry);
    return validateGitHubCandidateAttribution(
      fixture([
        { status: "ahead", total_commits: commits.length, commits },
        { commits: [{ sha: main }] },
      ]).repository,
      start,
      head,
      policy,
      undefined,
      [],
      main,
      mirror,
    );
  };
  return { run, merge, validate, dir };
}

test("API attribution accepts a clean merge of main from the mirror and rejects other merges", async () => {
  const r = updatedBranch();
  const clean = r.merge("main");
  await r.validate(clean);
  await expect(r.validate(clean, join(r.dir, "missing.git"))).rejects.toThrow(
    "attribution rejected",
  );
  await expect(r.validate(r.merge("side"))).rejects.toThrow("attribution rejected");
  r.run(["reset", "-q", "--hard", clean]);
  writeFileSync(join(r.dir, "main.txt"), "Main moved\nand one more line");
  r.run(["commit", "-qa", "--amend", "--no-edit"]);
  await expect(r.validate(r.run(["rev-parse", "HEAD"]))).rejects.toThrow("attribution rejected");
});

test("API attribution lets a member's commit on the branch through, but not its unexpected co-author", async () => {
  const person = { name: "Pascal", email: "434505+pmdroid@users.noreply.github.com" };
  const github = { name: "GitHub", email: "noreply@github.com" };
  const range = (message: string) => ({
    status: "ahead",
    total_commits: 1,
    commits: [{ sha: before, commit: { author: person, committer: github, message } }],
  });
  const validate = (message: string, member: boolean) =>
    validateGitHubCandidateAttribution(
      fixture([range(message)]).repository,
      base,
      before,
      policy,
      undefined,
      [],
      undefined,
      undefined,
      async (sha) => member && sha === before,
    );
  await validate("Merge main", true);
  await expect(validate("Merge main", false)).rejects.toThrow("attribution rejected");
  await expect(validate("Fix\n\nCo-authored-by: Eve <eve@example.com>", true)).rejects.toThrow(
    "unexpected Co-authored-by",
  );
});

test("a remote member commit is on the branch and GitHub records the member, or its signed web-flow", async () => {
  const members = [{ id: 434505, login: "pmdroid" }];
  const webFlow = { id: 19864447, login: "web-flow" };
  const check = (
    contains: string,
    committer: { id: number; login: string },
    verified: boolean,
    who = members,
  ) =>
    remoteMemberCommit(
      {
        ...fixture([
          { status: contains, commits: [] },
          { author: { id: 434505 }, committer, commit: { verification: { verified } } },
        ]).repository,
        branch: "paws/item",
        sha: before,
      },
      who,
    );
  expect(await check("ahead", webFlow, true)).toBe(true);
  expect(await check("identical", { id: 434505, login: "pmdroid" }, false)).toBe(true);
  expect(await check("ahead", webFlow, false)).toBe(false);
  expect(await check("diverged", webFlow, true)).toBe(false);
  expect(await check("ahead", { id: 7, login: "other" }, true)).toBe(false);
  expect(await check("ahead", webFlow, true, [])).toBe(false);
});

test("readGitHubCandidateTopology reports clean rebased, merged, and stale-base branches", async () => {
  const targetMain = "d".repeat(40);
  const olderMain = "e".repeat(40);
  const newerMain = "f".repeat(40);

  // Cleanly rebased single commit onto targetMain (even if main moved ahead afterward, merge_base === targetMain).
  const clean = fixture([
    {
      status: "ahead",
      ahead_by: 1,
      total_commits: 1,
      merge_base_commit: { sha: targetMain },
      commits: [{ sha: after, parents: [{ sha: targetMain }] }],
    },
  ]);
  expect(await readGitHubCandidateTopology(clean.repository, after, targetMain)).toEqual({
    rebasedOntoMain: true,
    mergeCommits: [],
    commits: 1,
    base: targetMain,
  });
  expect(clean.calls).toEqual([`/repos/acme/widgets/compare/main...${after}?per_page=100&page=1`]);

  // Cleanly rebased onto a newer main that descends from targetMain.
  const newer = fixture([
    {
      status: "ahead",
      ahead_by: 1,
      total_commits: 1,
      merge_base_commit: { sha: newerMain },
      commits: [{ sha: after, parents: [{ sha: newerMain }] }],
    },
    { status: "ahead" },
  ]);
  expect(await readGitHubCandidateTopology(newer.repository, after, targetMain)).toEqual({
    rebasedOntoMain: true,
    mergeCommits: [],
    commits: 1,
    base: newerMain,
  });
  expect(newer.calls).toEqual([
    `/repos/acme/widgets/compare/main...${after}?per_page=100&page=1`,
    `/repos/acme/widgets/compare/${targetMain}...${after}?per_page=1`,
  ]);

  // Branch merged targetMain into an older branch instead of rebasing.
  const merged = fixture([
    {
      status: "ahead",
      ahead_by: 2,
      total_commits: 2,
      merge_base_commit: { sha: targetMain },
      commits: [
        { sha: before, parents: [{ sha: olderMain }] },
        { sha: after, parents: [{ sha: before }, { sha: targetMain }] },
      ],
    },
  ]);
  expect(await readGitHubCandidateTopology(merged.repository, after, targetMain)).toEqual({
    rebasedOntoMain: true,
    mergeCommits: [after],
    commits: 2,
    base: targetMain,
  });

  // Branch was not rebased onto targetMain (still based on olderMain).
  const stale = fixture([
    {
      status: "diverged",
      ahead_by: 1,
      total_commits: 1,
      merge_base_commit: { sha: olderMain },
      commits: [{ sha: after, parents: [{ sha: olderMain }] }],
    },
    { status: "diverged" },
  ]);
  expect(await readGitHubCandidateTopology(stale.repository, after, targetMain)).toEqual({
    rebasedOntoMain: false,
    mergeCommits: [],
    commits: 1,
    base: olderMain,
  });

  // Malformed SHA returns null safely without calling GitHub.
  const invalid = fixture([]);
  expect(await readGitHubCandidateTopology(invalid.repository, "not-a-sha", targetMain)).toBeNull();
  expect(invalid.calls).toEqual([]);
});
