import { afterEach, describe, expect, test } from "bun:test";
import { changedRepositoryConfigError } from "../src/closeout-spec";
import { getWorkItem } from "../src/db";
import { createFakeMergeQueue } from "../src/github";
import {
  mergeHarnessPg,
  type HarnessItem,
  type MergeHarnessPg,
} from "../src/merge/advance-harness";
import { tempStore } from "./pglite";

const CONFIG = ".agents/paws.yaml";
const PRESETS = "version: 1\nagents:\n  presets:\n    small: {}\n";
const UNKNOWN_KEY = '`.agents/paws.yaml` is invalid: /agents has unknown key "presets"';

let harness: MergeHarnessPg | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

async function lane(
  content: string,
  options: Parameters<typeof mergeHarnessPg>[1] = { settings: { mainMoved: "ci" } },
): Promise<{ h: MergeHarnessPg; item: HarnessItem }> {
  const h = (harness = await mergeHarnessPg(await tempStore(), options));
  h.state.repositoryConfigError = (worktree, heads) =>
    changedRepositoryConfigError(worktree, heads.base, heads.head);
  const item = await h.addItem("ENG-1", { file: CONFIG, content });
  return { h, item };
}

describe("changedRepositoryConfigError", () => {
  test("returns the parser's message for a head that adds an unknown key", async () => {
    const { item } = await lane(PRESETS);
    expect(await changedRepositoryConfigError(item.worktree, item.base, item.accepted)).toBe(
      UNKNOWN_KEY,
    );
  });

  test("passes a head whose file parses", async () => {
    const { item } = await lane("version: 1\n");
    expect(
      await changedRepositoryConfigError(item.worktree, item.base, item.accepted),
    ).toBeUndefined();
  });

  test("does not parse a file the head leaves as it is on the base", async () => {
    const { h, item } = await lane(PRESETS);
    const next = await h.git(item.worktree, "rev-parse", "HEAD");
    expect(await changedRepositoryConfigError(item.worktree, next, next)).toBeUndefined();
  });

  test("a head that deletes the file is not a parse failure", async () => {
    const { h, item } = await lane(PRESETS);
    await h.git(item.worktree, "rm", "-q", CONFIG);
    await h.git(item.worktree, "commit", "-qm", "drop config");
    const deleted = await h.git(item.worktree, "rev-parse", "HEAD");
    expect(
      await changedRepositoryConfigError(item.worktree, item.accepted, deleted),
    ).toBeUndefined();
  });
});

describe("the merge lane with a pull request that changes .agents/paws.yaml", () => {
  test("holds a carried-forward head whose file doesn't parse, with the parser's message", async () => {
    const { h } = await lane(PRESETS);
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    const rebased = await h.remoteHead("ENG-1");
    const step = await h.pass("ENG-1");
    expect(step).toMatchObject({ kind: "wait", reason: "policy", head: rebased });
    expect((step as { message: string }).message).toContain(UNKNOWN_KEY);
    expect(h.github.merged).toEqual([]);
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");
  });

  test("squashes a head whose file parses as before", async () => {
    const { h } = await lane("version: 1\n");
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    const rebased = await h.remoteHead("ENG-1");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([rebased]);
  });

  test("with GitHub's merge queue, a head whose file doesn't parse is never queued", async () => {
    const queue = createFakeMergeQueue({ ahead: 1, headOf: async () => "" });
    const { h } = await lane(PRESETS, { settings: { order: "github-queue" }, queue });
    const step = await h.pass("ENG-1");
    expect(step).toMatchObject({ kind: "wait", reason: "policy", githubQueue: { queued: false } });
    expect((step as { message: string }).message).toContain(UNKNOWN_KEY);
    expect(queue.enqueued).toEqual([]);
    expect(h.github.merged).toEqual([]);
  });
});
