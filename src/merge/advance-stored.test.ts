import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { tempStore } from "../../test/pglite";
import { getItemCandidate } from "../db";
import { setJournalSink } from "../journal";
import { mergeHarnessPg, pendingCi, type MergeHarness } from "./advance-harness";

let harness: MergeHarness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

test("a candidate stored in the database merges at its head with no mirror", async () => {
  harness = await mergeHarnessPg(await tempStore(), { storedCandidates: true });
  const item = await harness.addItem("ENG-1");
  expect((await getItemCandidate(harness.db, "ENG-1"))?.sha).toBe(item.accepted);
  expect(await harness.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(harness.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([item.accepted]);
  expect(existsSync(path.join(harness.root, "repos"))).toBe(false);
});

test("a runner rebase records the new head in the database", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), {
    storedCandidates: true,
    mirror: true,
    settings: { mainMoved: "ci" },
  }));
  const item = await h.addItem("ENG-1");
  const main = await h.moveMain("side.txt", "side\n");
  let pushed = "";
  h.state.runnerRebase = async (id, heads) => {
    const as = ["-c", "user.email=runner@example.com", "-c", "user.name=Runner"];
    await h.git(item.worktree, "fetch", "-q", h.bare, "main");
    await h.git(item.worktree, ...as, "rebase", "-q", heads.main);
    await h.git(item.worktree, "push", "-qf", "origin", `HEAD:refs/heads/paws/${id}`);
    pushed = await h.git(item.worktree, "rev-parse", "HEAD");
    return { outcome: "rebased", head: pushed };
  };
  h.state.ci = pendingCi;
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci", base: main });
  expect((await getItemCandidate(h.db, "ENG-1"))?.sha).toBe(pushed);

  h.state.ci = () => undefined;
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([pushed]);
});

test("the control-plane rebase of a stored candidate records the pushed head in the database", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), {
    storedCandidates: true,
    mirror: true,
    settings: { mainMoved: "ci" },
  }));
  const item = await h.addItem("ENG-1");
  const main = await h.moveMain("side.txt", "side\n");
  h.state.runnerRebase = async () => ({ outcome: "failed", reason: "no eligible runner" });
  h.state.ci = pendingCi;
  const clones: string[][] = [];
  const fetches: string[][] = [];
  h.state.beforeGit = (args, env) => {
    if (args.includes("clone"))
      clones.push([...args.slice(args.indexOf("clone")), env!.GIT_CONFIG_GLOBAL!]);
    if (args.includes("fetch")) fetches.push(args.slice(args.indexOf("fetch")));
  };
  const step = await h.pass("ENG-1");
  expect(fetches.length).toBeGreaterThan(0);
  expect(fetches.filter((args) => !args.includes("--filter=blob:none"))).toEqual([]);
  expect(clones).toEqual([
    ["clone", "--filter=blob:none", "--no-checkout", h.bare, expect.any(String), "/dev/null"],
  ]);
  const head = await h.remoteHead("ENG-1");
  expect(head).not.toBe(item.accepted);
  expect(step).toMatchObject({ kind: "wait", reason: "ci", base: main, head });
  expect((await getItemCandidate(h.db, "ENG-1"))?.sha).toBe(head);
  expect(existsSync(path.join(h.root, "repos"))).toBe(false);
  expect(h.state.gitCwds.filter((cwd) => cwd.startsWith(h.mirror!))).toEqual([]);
});

test("with mirrors off and no mirror folder, update-branch, adoption and merge read GitHub", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), {
    storedCandidates: true,
    mirror: true,
    githubMirrors: false,
    settings: { mainMoved: "ci" },
  }));
  const item = await h.addItem("ENG-1");
  const main = await h.moveMain("side.txt", "side\n");
  h.state.runnerRebase = async () => {
    throw new Error("the runner is not asked");
  };
  h.state.ci = pendingCi;
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const step = await h.pass("ENG-1").finally(restore);
  expect(lines.filter((line) => line.includes("rebases"))).toEqual([]);
  const head = await h.remoteHead("ENG-1");
  expect(h.state.branchUpdates).toEqual([{ id: "ENG-1", expectedHead: item.accepted }]);
  expect(head).not.toBe(item.accepted);
  expect(step).toMatchObject({ kind: "wait", reason: "ci", base: main, head });
  expect((await getItemCandidate(h.db, "ENG-1"))?.sha).toBe(head);

  h.state.ci = () => undefined;
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([head]);
  expect(existsSync(path.join(h.root, "repos"))).toBe(false);
  expect(h.state.gitCwds.filter((cwd) => cwd.startsWith(h.mirror!))).toEqual([]);
});

test("with mirrors on, the runner's rebase is adopted and merged in the mirror", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), {
    mirror: true,
    githubMirrors: true,
    settings: { mainMoved: "ci" },
  }));
  const item = await h.addItem("ENG-1");
  const main = await h.moveMain("side.txt", "side\n");
  let pushed = "";
  h.state.runnerRebase = async (id, heads) => {
    const as = ["-c", "user.email=runner@example.com", "-c", "user.name=Runner"];
    await h.git(item.worktree, "fetch", "-q", h.bare, "main");
    await h.git(item.worktree, ...as, "rebase", "-q", heads.main);
    await h.git(item.worktree, "push", "-qf", "origin", `HEAD:refs/heads/paws/${id}`);
    pushed = await h.git(item.worktree, "rev-parse", "HEAD");
    return { outcome: "rebased", head: pushed };
  };
  h.state.ci = pendingCi;
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci", base: main });
  expect(await h.git(h.mirror!, "rev-parse", h.candidate("ENG-1"))).toBe(pushed);

  h.state.ci = () => undefined;
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([pushed]);
  expect(h.state.branchUpdates).toEqual([]);
  expect(h.state.gitCwds.filter((cwd) => cwd === h.mirror).length).toBeGreaterThan(0);
});

test("with mirrors off, a head GitHub made with a different patch is refused", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), {
    storedCandidates: true,
    mirror: true,
    githubMirrors: false,
    settings: { mainMoved: "ci" },
  }));
  await h.addItem("ENG-1");
  await h.moveMain("side.txt", "side\n");
  h.state.updateBranch = async () => {
    const clone = path.join(h.root, "github-other");
    await h.git(h.root, "clone", "-q", h.bare, clone);
    const as = ["-c", "user.email=gh@example.com", "-c", "user.name=GitHub"];
    await h.git(clone, "checkout", "-q", "main");
    await Bun.write(path.join(clone, "ENG-1.txt"), "something else\n");
    await h.git(clone, "add", ".");
    await h.git(clone, ...as, "commit", "-qm", "ENG-1 change");
    await h.git(clone, "push", "-qf", "origin", "HEAD:refs/heads/paws/ENG-1");
    const headRefOid = await h.git(clone, "rev-parse", "HEAD");
    return {
      status: 200,
      body: { data: { updatePullRequestBranch: { pullRequest: { headRefOid } } } },
    };
  };
  h.state.runnerRebase = async () => ({ outcome: "failed", reason: "no eligible runner" });
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  await h.pass("ENG-1").finally(restore);
  expect(lines.filter((line) => line.includes("without GitHub's update-branch"))).toEqual([
    expect.stringContaining("its patch-id differs from the accepted head's"),
  ]);
  expect(h.state.gitCwds.filter((cwd) => cwd.startsWith(h.mirror!))).toEqual([]);
});

test("with mirrors off, a head GitHub made in a different number of commits with the same patch is adopted", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), {
    storedCandidates: true,
    mirror: true,
    githubMirrors: false,
    settings: { mainMoved: "ci" },
  }));
  await h.addItem("ENG-1");
  const main = await h.moveMain("side.txt", "side\n");
  let headRefOid = "";
  h.state.updateBranch = async () => {
    const clone = path.join(h.root, "github-split");
    await h.git(h.root, "clone", "-q", h.bare, clone);
    const as = ["-c", "user.email=gh@example.com", "-c", "user.name=GitHub"];
    await h.git(clone, "checkout", "-q", "main");
    for (const content of ["draft\n", "ENG-1\n"]) {
      await Bun.write(path.join(clone, "ENG-1.txt"), content);
      await h.git(clone, "add", ".");
      await h.git(clone, ...as, "commit", "-qm", "ENG-1 change");
    }
    await h.git(clone, "push", "-qf", "origin", "HEAD:refs/heads/paws/ENG-1");
    headRefOid = await h.git(clone, "rev-parse", "HEAD");
    return {
      status: 200,
      body: { data: { updatePullRequestBranch: { pullRequest: { headRefOid } } } },
    };
  };
  h.state.runnerRebase = async () => ({ outcome: "failed", reason: "no eligible runner" });
  h.state.ci = pendingCi;
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const step = await h.pass("ENG-1").finally(restore);
  expect(lines.filter((line) => line.includes("rebases"))).toEqual([]);
  expect(step).toMatchObject({ kind: "wait", reason: "ci", base: main, head: headRefOid });
  expect((await getItemCandidate(h.db, "ENG-1"))?.sha).toBe(headRefOid);
  expect(h.state.gitCwds.filter((cwd) => cwd.startsWith(h.mirror!))).toEqual([]);
});

test("with mirrors off, a branch GitHub moved but could not diff is rebased over its new head", async () => {
  const h = (harness = await mergeHarnessPg(await tempStore(), {
    storedCandidates: true,
    mirror: true,
    githubMirrors: false,
    settings: { mainMoved: "ci" },
  }));
  const item = await h.addItem("ENG-1");
  const main = await h.moveMain("side.txt", "side\n");
  h.state.compareDiffStatus = 502;
  h.state.runnerRebase = async () => ({ outcome: "failed", reason: "no eligible runner" });
  h.state.ci = pendingCi;
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const step = await h.pass("ENG-1").finally(restore);
  expect(h.state.branchUpdates).toEqual([{ id: "ENG-1", expectedHead: item.accepted }]);
  expect(lines.filter((line) => line.includes("without GitHub's update-branch"))).toEqual([
    expect.stringContaining("GitHub could not diff"),
  ]);
  const head = await h.remoteHead("ENG-1");
  expect(head).not.toBe(item.accepted);
  expect(step).toMatchObject({ kind: "wait", reason: "ci", base: main, head });
  expect((await getItemCandidate(h.db, "ENG-1"))?.sha).toBe(head);
  expect(h.state.gitCwds.filter((cwd) => cwd.startsWith(h.mirror!))).toEqual([]);
});
