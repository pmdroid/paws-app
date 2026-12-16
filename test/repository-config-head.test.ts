import { afterEach, expect, test } from "bun:test";
import { changedRepositoryConfigError } from "../src/closeout-spec";
import { createFakeMergeQueue } from "../src/github";
import { mergeHarnessPg, type MergeHarnessPg } from "../src/merge/advance-harness";
import { tempStore } from "./pglite";

const CONFIG = ".agents/paws.yaml";
const PRESETS = "version: 1\nagents:\n  presets:\n    small: {}\n";
const UNKNOWN_KEY = '`.agents/paws.yaml` is invalid: /agents has unknown key "presets"';
let h: MergeHarnessPg | undefined;
afterEach(async () => void (await h?.cleanup()));

async function lane(options: Parameters<typeof mergeHarnessPg>[1] = {}) {
  h = await mergeHarnessPg(await tempStore(), options);
  h.state.repositoryConfigError = (worktree, heads) =>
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
  expect(await check(repaired, await commit(`version: 1\n${"#".repeat(70_000)}\n`))).toContain(
    "is larger than",
  );
  expect(await check(repaired, await commit(null))).toBeUndefined();
}, 60_000);

test("the merge lane holds a carried-forward head whose file doesn't parse, and squashes one that does", async () => {
  for (const [content, merged] of [
    [PRESETS, false],
    ["version: 1\n", true],
  ] as const) {
    const m = await lane({ settings: { mainMoved: "ci" } });
    await m.addItem("ENG-1", { file: CONFIG, content });
    await m.moveMain("side.txt", "side\n");
    expect(await m.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    const step = await m.pass("ENG-1");
    if (merged) expect(step).toEqual({ kind: "merged" });
    else
      expect(step).toMatchObject({
        kind: "wait",
        reason: "policy",
        head: await m.remoteHead("ENG-1"),
      });
    if (!merged) expect((step as { message: string }).message).toContain(UNKNOWN_KEY);
    expect(m.github.merged).toHaveLength(merged ? 1 : 0);
    await m.cleanup();
    h = undefined;
  }
}, 60_000);

test("with GitHub's merge queue, a head whose file doesn't parse is never queued", async () => {
  const queue = createFakeMergeQueue({ ahead: 1, headOf: async () => "" });
  const m = await lane({ settings: { order: "github-queue" }, queue });
  await m.addItem("ENG-1", { file: CONFIG, content: PRESETS });
  const step = await m.pass("ENG-1");
  expect(step).toMatchObject({ kind: "wait", reason: "policy", githubQueue: { queued: false } });
  expect((step as { message: string }).message).toContain(UNKNOWN_KEY);
  expect(queue.enqueued).toEqual([]);
});
