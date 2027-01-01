import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runCloseoutGate } from "../src/closeout/run";
import { CloseoutWaiting } from "../src/core";
import {
  applyRunnerCloseoutStepSteps,
  getCloseoutProgress,
  insertQueuedItem,
  type RunnerCloseoutStep,
} from "../src/db";
import { createDbCloseoutProgress } from "../src/loop/closeout-progress";
import { tempStore } from "./pglite";

const exec = promisify(execFile);
const MINUTE = 60_000;
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

type EventOf<E> = E extends unknown ? Omit<E, "head" | "kind" | "command" | "attempt"> : never;
type Event = EventOf<RunnerCloseoutStep>;

const command = (id: string, extra = "") =>
  `  - { id: ${id}, kind: command, gate: beforePR, exec: ["${id}"], timeoutSeconds: 3000${extra} }`;
const review = (id: string, extra = "") =>
  `  - { id: ${id}, kind: review, gate: beforePR, skill: .agents/skills/review/SKILL.md, independence: { differentSession: true, differentModel: true }, failOn: P2${extra} }`;

/* Why: Every command and every review is an execution, and Closeout starts over each time that one of them ended. */
async function closeout(items: string[], top = "") {
  const root = await mkdtemp(path.join(tmpdir(), "paws-step-times-"));
  const { db, close } = await tempStore();
  cleanup.push(() => rm(root, { recursive: true, force: true }), close);
  const item = await insertQueuedItem(db, { id: "ENG-1", sessionKey: "ses_1", now: Date.now() });
  const dir = path.join(root, "repo");
  const git = async (...args: string[]) => (await exec("git", ["-C", dir, ...args])).stdout.trim();
  await exec("git", ["init", "--bare", "-b", "main", path.join(root, "origin.git")]);
  await exec("git", ["clone", path.join(root, "origin.git"), dir]);
  await git("config", "user.email", "paws-test@example.com");
  await git("config", "user.name", "Paws Test");
  await git("config", "commit.gpgsign", "false");
  await mkdir(path.join(dir, ".agents/skills/review"), { recursive: true });
  await writeFile(path.join(dir, ".agents/skills/review/SKILL.md"), "# Review\n");
  await writeFile(
    path.join(dir, ".agents/closeout.yaml"),
    ['specVersion: "0.1"', ...(top ? [top] : []), "items:", ...items, ""].join("\n"),
  );
  await git("add", ".");
  await git("commit", "-m", "init");
  await git("push", "origin", "HEAD:main");
  const base = await git("rev-parse", "HEAD");
  await writeFile(path.join(dir, "a.ts"), "export const a = 1;\n");
  await git("add", ".");
  await git("commit", "-m", "task");
  const head = await git("rev-parse", "HEAD");

  const results = new Map<string, { exitCode: number; durationMs: number; stdout: string }>();
  const answered = new Set<string>();
  const progress = createDbCloseoutProgress(db, item.id);
  const look = () =>
    runCloseoutGate({
      ...{ worktree: dir, taskId: item.id, base, head, progress },
      candidate: { session: "agent-session", model: "claude", provider: "anthropic" },
      pawsHome: path.join(root, "paws"),
      reviewer: {
        async review({ itemId }) {
          if (!answered.has(itemId)) throw new CloseoutWaiting([itemId]);
          return { session: "review", model: "codex", provider: "openai", findings: [] };
        },
      },
      commandRunner: {
        async runLogged({ argv, itemId, onOutput }) {
          const result = results.get(itemId!);
          if (!result) throw new CloseoutWaiting([itemId!]);
          onOutput?.("stdout", result.stdout, false);
          onOutput?.("stderr", "1 fail\n", false);
          return {
            ...{ argv, exitCode: result.exitCode, durationMs: result.durationMs },
            ...{ timedOut: false, dirty: false, headMoved: false, truncated: false },
            artifacts: [],
          };
        },
      },
    }).catch((error: unknown) => {
      if (error instanceof CloseoutWaiting) return error.executions;
      throw error;
    });
  const says = (event: Event, at: number) =>
    db.transaction((q) => {
      const step = { head, kind: "command", command: "", attempt: 1, ...event };
      return applyRunnerCloseoutStepSteps(q, item.id, head, step as RunnerCloseoutStep, at);
    });
  const rows = async () =>
    Object.fromEntries(
      (await getCloseoutProgress(db, item.id, head))!.steps.map((step) => [step.id, step]),
    );
  return { look, says, rows, results, answered };
}

const passed = (durationMs = 1) => ({ exitCode: 0, durationMs, stdout: "ok\n" });

test("a Closeout that starts over keeps the steps, attempts and times of its round", async () => {
  const f = await closeout([command("lint"), command("test", ", after: [lint]")]);
  expect(await f.look()).toEqual(["lint"]);
  f.results.set("lint", passed());
  expect(await f.look()).toEqual(["test"]);
  const startedAt = Date.now() - 20 * MINUTE;
  await f.says({ type: "started", id: "test" }, startedAt);
  await f.says({ type: "output", id: "test", tail: "300 pass" }, startedAt + MINUTE);
  const before = await f.rows();
  expect(before.lint).toMatchObject({ state: "passed", attempt: 1, stdout: "ok\n" });
  expect(before.test).toMatchObject({ state: "running", startedAt, liveTail: "300 pass" });

  for (let looks = 0; looks < 3; looks++) expect(await f.look()).toEqual(["test"]);
  expect(await f.rows()).toEqual(before);
});

test("a command's step has the runner's own times and its output, also when it failed", async () => {
  const f = await closeout([command("test")]);
  expect(await f.look()).toEqual(["test"]);
  const startedAt = Date.now() - 20 * MINUTE;
  const finishedAt = startedAt + 9 * MINUTE;
  const result = { exitCode: 1, durationMs: 9 * MINUTE, timedOut: false };
  await f.says({ type: "started", id: "test" }, startedAt);
  await f.says({ type: "finished", id: "test", state: "failed", ...result }, finishedAt);
  f.results.set("test", { ...result, stdout: "two scenarios failed\n" });
  expect(await f.look()).toMatchObject({ outcome: "exhausted" });
  expect((await f.rows()).test).toMatchObject({
    ...{ state: "failed", attempt: 1, startedAt, finishedAt },
    ...{ stdout: "two scenarios failed\n", stderr: "1 fail\n" },
  });
});

test("a command whose runner reported nothing never ends in the future", async () => {
  const f = await closeout([command("test")]);
  f.results.set("test", passed(8 * MINUTE));
  await f.look();
  const { test: row } = await f.rows();
  expect(row!.finishedAt).toBeLessThanOrEqual(Date.now());
  expect(row!.finishedAt! - row!.startedAt!).toBe(8 * MINUTE);
});

test("another round at the same commit runs its commands again", async () => {
  const f = await closeout([command("test")]);
  f.results.set("test", { exitCode: 1, durationMs: 1, stdout: "first\n" });
  expect(await f.look()).toMatchObject({ outcome: "exhausted" });
  f.results.clear();
  expect(await f.look()).toEqual(["test"]);
  expect((await f.rows()).test).toMatchObject({ state: "pending", stdout: "" });
  f.results.set("test", { exitCode: 0, durationMs: 1, stdout: "second\n" });
  expect(await f.look()).toMatchObject({ outcome: "accepted" });
  expect((await f.rows()).test).toMatchObject({ state: "passed", attempt: 2, stdout: "second\n" });
});

test("a review has its verdict while the checks after it still run", async () => {
  const f = await closeout(
    [command("lint", ", fast: true"), command("slow"), review("review")],
    "review_first: {}",
  );
  f.results.set("lint", passed());
  expect(await f.look()).toEqual(["review"]);
  const { review: asked } = await f.rows();
  expect(asked).toMatchObject({ state: "running", startedAt: expect.any(Number) });
  f.answered.add("review");
  expect(await f.look()).toEqual(["slow"]);
  const { review: judged } = await f.rows();
  expect(judged).toMatchObject({
    ...{ state: "passed", attempt: 1, startedAt: asked!.startedAt },
    finishedAt: expect.any(Number),
  });
  expect(await f.look()).toEqual(["slow"]);
  expect((await f.rows()).review).toEqual(judged!);
});

test("a review that answered says so while another one still runs", async () => {
  const f = await closeout([
    review("review", ", parallel: true"),
    review("security", ", parallel: true"),
  ]);
  await f.look();
  const { review: asked } = await f.rows();
  f.answered.add("review");
  expect(await f.look()).toEqual(["security"]);
  expect((await f.rows()).review).toMatchObject({
    ...{ state: "running", startedAt: asked!.startedAt },
    detail: "Answered, and counts once the other reviews have answered too",
  });
});
