import { afterEach, expect, test } from "bun:test";
import { createGitRemote } from "../../test/git-remote";
import { isTransient } from "../core";
import {
  readRemoteCandidateRange,
  readRemoteChangedLines,
  readRemoteChangedPathsAtHead,
  remoteCommitPatchIds,
  sameRemoteCandidatePatch,
  validateRemoteCandidateAttribution,
} from "./candidate-reads";

const paws = { name: "paws[bot]", email: "123+paws[bot]@users.noreply.github.com" };
const person = { name: "Pascal", email: "434505+pmdroid@users.noreply.github.com" };
const policy = { bot: { login: "paws[bot]", ...paws }, credit: null, session: null };

const remotes: { remove(): void }[] = [];
afterEach(() => {
  for (const created of remotes.splice(0)) created.remove();
});

const lines = (count: number, changed: Record<number, string> = {}) =>
  Array.from({ length: count }, (_, index) => `${changed[index] ?? `line ${index}`}\n`).join("");

function branch(files?: Record<string, string>) {
  const remote = createGitRemote(files);
  remotes.push(remote);
  remote.run(["checkout", "-q", "-b", "paws/item"]);
  return remote;
}

type Remote = ReturnType<typeof branch>;

const validate = (
  remote: Remote,
  head: string,
  options: { adopted?: string[]; member?: (sha: string) => boolean } = {},
) =>
  validateRemoteCandidateAttribution(
    remote.source,
    { base: remote.start, head, adoptedPatchIds: options.adopted ?? [] },
    policy,
    async (sha) => options.member?.(sha) ?? false,
  );

test("every commit of the candidate must be Paws's", async () => {
  const remote = branch();
  await validate(remote, remote.commit({ "a.ts": "1\n" }, paws));
  await validate(remote, remote.start);
  await expect(validate(remote, remote.commit({ "b.ts": "2\n" }, person))).rejects.toThrow(
    "attribution rejected",
  );
  remote.run(["checkout", "-q", "--orphan", "other"]);
  await expect(validate(remote, remote.commit({ "c.ts": "3\n" }, paws))).rejects.toThrow();
});

test("a commit a person added earlier passes by its patch, also after a rebase moved it", async () => {
  const remote = branch({ notes: lines(30) });
  const added = remote.commit({ notes: lines(30, { 20: "theirs" }) }, person);
  const adopted = await remoteCommitPatchIds(remote.source, [added]);
  expect(adopted).toHaveLength(1);
  await validate(remote, added, { adopted });
  await expect(validate(remote, added)).rejects.toThrow("attribution rejected");
  remote.run(["reset", "-q", "--hard", remote.start]);
  remote.commit({ notes: `one more\n${lines(30)}` }, paws);
  const moved = remote.commit({ notes: `one more\n${lines(30, { 20: "theirs" })}` }, person);
  await validate(remote, moved, { adopted });
  remote.run(["reset", "-q", "--hard", remote.start]);
  const changed = remote.commit({ notes: lines(30, { 20: "different" }) }, person);
  await expect(validate(remote, changed, { adopted })).rejects.toThrow("attribution rejected");
});

test("commits that are on main now pass, and only those", async () => {
  const remote = branch();
  const landed = remote.commit({ "a.ts": "1\n" }, person);
  const head = remote.commit({ "b.ts": "2\n" }, paws);
  await expect(validate(remote, head)).rejects.toThrow("attribution rejected");
  remote.run(["branch", "-f", "main", landed]);
  await validate(remote, head);
});

test("a clean merge of main passes, and every other merge is rejected", async () => {
  const remote = branch();
  const work = remote.commit({ "item.ts": "work\n" }, paws);
  remote.run(["checkout", "-q", "main"]);
  remote.commit({ "main.ts": "moved\n" }, person);
  remote.run(["checkout", "-q", "-b", "side", remote.start]);
  remote.commit({ "side.ts": "side\n" }, paws);
  const merged = (other: string) => {
    remote.run(["checkout", "-q", "paws/item"]);
    remote.run(["reset", "-q", "--hard", work]);
    remote.run(["merge", "-q", "--no-ff", "--no-edit", other], person);
    return remote.run(["rev-parse", "HEAD"]);
  };
  await expect(validate(remote, merged("side"))).rejects.toThrow("attribution rejected");
  const clean = merged("main");
  await validate(remote, clean);
  remote.run(["checkout", "-q", "HEAD", "--", "."]);
  remote.run(["reset", "-q", "--soft", `${clean}~1`]);
  await expect(validate(remote, remote.commit({}, person))).rejects.toThrow("attribution rejected");
});

test("a member's commit passes, but not an unexpected co-author on it", async () => {
  const remote = branch();
  const own = remote.commit({ "a.ts": "1\n" }, person, "Merge main");
  await validate(remote, own, { member: (sha) => sha === own });
  await expect(validate(remote, own)).rejects.toThrow("attribution rejected");
  const shared = remote.commit(
    { "b.ts": "2\n" },
    person,
    "Fix\n\nCo-authored-by: Eve <eve@example.com>",
  );
  await expect(validate(remote, shared, { member: () => true })).rejects.toThrow(
    "unexpected Co-authored-by",
  );
});

test("an outage while the attribution is read can be tried again", async () => {
  const remote = branch();
  const head = remote.commit({ "a.ts": "1\n" }, paws);
  remote.access.answers.read = { state: "unavailable", message: "Down" };
  const error = await validate(remote, head).catch((caught: unknown) => caught);
  expect(isTransient(error)).toBe(true);
});

test("a rebased change counts as the same one only while its files are the same", async () => {
  const remote = branch({ widgets: lines(6), other: "1\n" });
  const change = { widgets: lines(6, { 2: "new" }) };
  const before = remote.commit(change, paws);
  const rebase = (main: Record<string, string>, work: Record<string, string>) => {
    remote.run(["checkout", "-q", "main"]);
    remote.run(["reset", "-q", "--hard", remote.start]);
    const base = remote.commit(main, person);
    remote.run(["checkout", "-q", "-B", "paws/item"]);
    return { base, after: remote.commit(work, paws) };
  };
  const same = (after: string, base: string) =>
    sameRemoteCandidatePatch(remote.source, before, after, base);
  const elsewhere = rebase({ other: "2\n" }, change);
  expect(await same(elsewhere.after, elsewhere.base)).toBe(true);
  const different = rebase({ other: "2\n" }, { widgets: lines(6, { 2: "different" }) });
  expect(await same(different.after, different.base)).toBe(false);
  const moved = rebase(
    { widgets: `first\n${lines(6)}` },
    { widgets: `first\n${lines(6, { 2: "new" })}` },
  );
  expect(await same(moved.after, moved.base)).toBe(false);
  expect(await same("not a commit", moved.base)).toBe(false);
});

test("the same lines changed at another place are not the same change", async () => {
  const block = "shelf\nold\nend\n";
  const remote = branch({ widgets: block + block });
  const before = remote.commit({ widgets: block.replace("old", "new") + block }, paws);
  remote.run(["reset", "-q", "--hard", remote.start]);
  const after = remote.commit({ widgets: block + block.replace("old", "new") }, paws);
  expect(await sameRemoteCandidatePatch(remote.source, before, after, remote.start)).toBe(false);
});

test("the paths at the head leave out removed files and the old name of a renamed one", async () => {
  const remote = branch({ deleted: "gone\n", edited: "1\n", "old-name": lines(9) });
  const head = remote.commit(
    { deleted: null, edited: "2\n", "old-name": null, "new name": lines(9) },
    paws,
  );
  expect(await readRemoteChangedPathsAtHead(remote.source, remote.start, head)).toEqual([
    "edited",
    "new name",
  ]);
});

test("changed lines count a rename as no change and have no number for a binary file", async () => {
  const remote = branch({ "a.ts": lines(9), "old.ts": lines(20) });
  const head = remote.commit(
    { "a.ts": lines(10, { 3: "new" }), "old.ts": null, "renamed.ts": lines(20) },
    paws,
  );
  expect(await readRemoteChangedLines(remote.source, remote.start, head)).toBe(3);
  const binary = remote.commit({ "a.png": new Uint8Array([0, 1, 2, 0]) }, paws);
  expect(await readRemoteChangedLines(remote.source, remote.start, binary)).toBeNull();
});

test("a candidate's range starts where it left main", async () => {
  const remote = branch();
  remote.commit({ "a.ts": "1\n" }, paws);
  const head = remote.commit({ "b.ts": "2\n" }, paws);
  remote.run(["checkout", "-q", "main"]);
  remote.commit({ "c.ts": "3\n" }, person);
  expect(await readRemoteCandidateRange(remote.source, head)).toEqual({
    head,
    base: remote.start,
    commits: 2,
  });
});

test("a range that starts at a given commit counts from there, and refuses work that left it", async () => {
  const remote = branch();
  const start = remote.commit({ "a.ts": "1\n" }, person);
  const head = remote.commit({ "b.ts": "2\n" }, paws);
  expect(await readRemoteCandidateRange(remote.source, head, start)).toEqual({
    ...{ head, base: start, commits: 1 },
  });
  await expect(readRemoteCandidateRange(remote.source, start, head)).rejects.toThrow(
    `${start.slice(0, 7)} doesn't build on ${head.slice(0, 7)}`,
  );
});
