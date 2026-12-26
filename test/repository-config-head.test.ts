import { afterEach, expect, test } from "bun:test";
import {
  changedRepositoryConfigError,
  createFakeGitReader,
  useGitReader,
} from "../src/closeout-spec";
import { createFakeMergeQueue } from "../packages/plugin-github/src/github";
import { mergeHarnessPg, type MergeHarnessPg } from "./merge/advance-harness";
import { tempStore } from "./pglite";

const CONFIG = ".agents/paws.yaml";
const PRESETS = "version: 1\nagents:\n  presets:\n    small: {}\n";
const UNKNOWN_KEY = '`.agents/paws.yaml` is invalid: /agents has unknown key "presets"';
let h: MergeHarnessPg | undefined;
afterEach(async () => void (await h?.cleanup()));

async function lane(options: Parameters<typeof mergeHarnessPg>[1] = {}) {
  h = await mergeHarnessPg(await tempStore(), options);
  h.state.repositoryConfigError = (_, worktree, heads) =>
    changedRepositoryConfigError(worktree, heads.base, heads.head);
  return h;
}

test("the head's changed .agents/paws.yaml is parsed; a deleted, untouched or main-only file isn't blamed", async () => {
  const m = await lane();
  await m.moveMain(CONFIG, PRESETS);
  const item = await m.addItem("ENG-1");
  const repaired = await m.moveMain(CONFIG, "version: 1\n");
  await m.git(item.worktree, "fetch", "-q", "origin", "main");
  const check = (base: string, head: string) =>
    changedRepositoryConfigError(item.worktree, base, head);
  expect(await check(repaired, item.accepted)).toBeUndefined();
  const commit = async (content: string | null) => {
    if (content === null) await m.git(item.worktree, "rm", "-q", CONFIG);
    else await Bun.write(`${item.worktree}/${CONFIG}`, content);
    await m.git(item.worktree, "commit", "-qam", "config");
    return m.git(item.worktree, "rev-parse", "HEAD");
  };
  expect(await check(repaired, await commit(`${PRESETS}# x\n`))).toBe(UNKNOWN_KEY);
  const big = `version: 1\n${"#".repeat(70_000_000)}\n`;
  expect(await check(repaired, await commit(big))).toContain("is larger than");
  expect(await check(repaired, await commit(null))).toBeUndefined();
}, 60_000);

test("the merge lane holds a carried-forward head whose file doesn't parse, and squashes one that does", async () => {
  for (const merged of [false, true]) {
    const m = await lane({ settings: { mainMoved: "ci" } });
    await m.addItem("ENG-1", { file: CONFIG, content: merged ? "version: 1\n" : PRESETS });
    await m.moveMain("side.txt", "side\n");
    expect(await m.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    expect(await m.pass("ENG-1")).toMatchObject(
      merged
        ? { kind: "merged" }
        : { kind: "wait", reason: "policy", message: expect.stringContaining(UNKNOWN_KEY) },
    );
    expect(m.github.merged).toHaveLength(merged ? 1 : 0);
    await m.cleanup();
    h = undefined;
  }
}, 60_000);

test("with GitHub's merge queue, a head whose file doesn't parse is never queued", async () => {
  const queue = createFakeMergeQueue({ ahead: 1, headOf: async () => "" });
  const m = await lane({ settings: { order: "queue" }, queue });
  await m.addItem("ENG-1", { file: CONFIG, content: PRESETS });
  expect(await m.pass("ENG-1")).toMatchObject({
    reason: "policy",
    githubQueue: { queued: false },
    message: expect.stringContaining(UNKNOWN_KEY),
  });
  expect(queue.enqueued).toEqual([]);
});

test("a GitHub read that fails for now is retried; a size the tree reports is refused unread", async () => {
  const reader = createFakeGitReader({ [CONFIG]: PRESETS });
  reader.readError = "HTTP 503";
  const blobs = [{ mode: "100644", object: "x", path: CONFIG, size: 1 }];
  const fill = async () => ({ ok: false, stderr: "HTTP 503", kind: "unavailable" }) as const;
  const changedPaths = async () => ({ ok: true as const, paths: [CONFIG] });
  useGitReader({ ...reader, listBlobs: async () => ({ ok: true, blobs }), changedPaths, fill });
  try {
    await expect(changedRepositoryConfigError("repo", "a", "b")).rejects.toThrow("could not read");
    blobs[0]!.size = 70_000_000;
    expect(await changedRepositoryConfigError("repo", "a", "b")).toContain("is larger than");
  } finally {
    useGitReader(null);
  }
});
