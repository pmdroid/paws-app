import { migratedHome } from "./helpers";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktree, ensureBareMirror, git, worktreePath } from "../src/acp";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  beginImplementRun,
  getRun,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listOutbox,
  applyWorkItemEvent,
} from "../src/db";
import { startPaws, type StartOptions } from "../src/index";

for (const state of [
  "running",
  "verifying",
  "recovering",
  "merge_queue",
  "paused",
  "awaiting_input",
] as const) {
  test(`a clock gap over two hours leaves legacy App ${state} work, its run and its worktree as they were`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "paws-app-recovery-")));
    const home = join(root, "home");
    mkdirSync(join(home, ".kyotoagent"), { recursive: true });
    expect(realpathSync(home)).toBe(home);
    expect(realpathSync(join(home, ".kyotoagent"))).toBe(join(home, ".kyotoagent"));
    const pawsHome = join(home, ".paws");
    mkdirSync(pawsHome);
    await migratedHome(pawsHome);
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: home,
      KYOTOAGENT_ROOT: join(home, ".kyotoagent"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const source = join(root, "source");
    await git(["init", "-b", "main", source], { env });
    writeFileSync(join(source, "base"), "ancestor");
    await git(["-C", source, "add", "."], { env });
    await git(
      [
        "-C",
        source,
        "-c",
        "user.name=Ancestor",
        "-c",
        "user.email=ancestor@example.invalid",
        "commit",
        "-m",
        "base",
      ],
      { env },
    );
    await ensureBareMirror({ remoteUrl: source, owner: "acme", repo: "demo", pawsRoot: pawsHome });
    await createWorktree({ owner: "acme", repo: "demo", itemId: "legacy", pawsRoot: pawsHome });
    const tree = worktreePath(pawsHome, "legacy");
    writeFileSync(join(tree, "dirty"), "preserve exact legacy WIP");
    const before = (await git(["-C", tree, "rev-parse", "HEAD"], { env })).trim();
    const clock = new FakeClock(Date.now());
    const options: StartOptions = { hostClock: clock };
    const paws = await startPaws(
      {
        PAWS_HOME: pawsHome,
        PAWS_PORT: "0",
        PAWS_HOST: "127.0.0.1",
        PAWS_GITHUB_REPOS: "acme/demo",
      },
      options,
    );
    try {
      await insertQueuedItem(paws.store, {
        id: "legacy",
        branchName: "paws/legacy",
        now: clock.now(),
      });
      const { run } = await beginImplementRun(paws.store, "legacy", clock.now(), {
        phase: "running",
        wipCommit: before,
        baseSha: before,
      });
      for (const event of state === "paused"
        ? (["pause"] as const)
        : state === "awaiting_input"
          ? (["blocking_question"] as const)
          : state === "recovering"
            ? (["lease_expired"] as const)
            : state === "verifying"
              ? (["turn_ended"] as const)
              : state === "merge_queue"
                ? (["turn_ended", "closeout_accepted"] as const)
                : [])
        await applyWorkItemEvent(paws.store, "legacy", event);
      const held = (await getWorkItem(paws.store, "legacy"))!;
      const runStatus = (await getRun(paws.store, run.id))?.status;
      const posts = async () =>
        (await listOutbox(paws.store)).filter((row) => row.op !== "linear.session.summary");
      const outbox = (await posts()).length;
      clock.sleep(2 * 60 * 60_000 + 1);
      const wakes = () => paws.store.run((q) => q.all(q.orm.select().from(q.t.wake)));
      for (let i = 0; i < 100 && (await wakes()).length === 0; i++) await Bun.sleep(10);
      expect(await wakes()).not.toEqual([]);
      expect(
        (await listJobs(paws.store)).some(
          (job) =>
            (job.queue === JOB_KIND.start || job.queue === JOB_KIND.resume) &&
            job.status === "pending",
        ),
      ).toBe(false);
      expect(await getWorkItem(paws.store, "legacy")).toMatchObject({
        state: held.state,
        currentRunId: run.id,
        checkpoint: held.checkpoint,
        acceptedHead: held.acceptedHead,
        branchName: "paws/legacy",
      });
      expect((await getRun(paws.store, run.id))?.status).toBe(runStatus);
      expect(await posts()).toHaveLength(outbox);
      expect((await git(["-C", tree, "rev-parse", "HEAD"], { env })).trim()).toBe(before);
      expect(readFileSync(join(tree, "dirty"), "utf8")).toBe("preserve exact legacy WIP");
    } finally {
      await paws.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
