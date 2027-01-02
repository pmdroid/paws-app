import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, ne } from "drizzle-orm";
import { CloseoutWaiting } from "../src/core";
import {
  ensureCloseoutProgress,
  listCloseoutProgress,
  listWaitsSteps,
  recordItemCandidate,
} from "../src/db";
import { readRunnerCommand } from "../src/executions";
import { dropRepositoryChecks, runRepositoryChecks } from "../src/loop/repository-checks";
import type { RunnerResult } from "../src/runner-protocol";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";
import { BASE, HEAD, NEXT_HEAD, workExecutionFixture } from "./work-execution-fixture";

type Fixture = Awaited<ReturnType<typeof workExecutionFixture>>;
type Input = Parameters<typeof runRepositoryChecks>[2];
const open: Fixture[] = [];

afterEach(async () => {
  for (const f of open.splice(0)) await f.close();
});

const ROUTE = {
  ...{ name: "docs", profile: "light", paths: ["docs/**"], maxFiles: 3, maxLines: 80 },
  highRiskGlobs: ["infra/**"],
};
const report = (...ids: string[]) =>
  JSON.stringify({
    ...{ pending: [], blocked: null, rules: [] },
    required: ids.map((id) => ({
      ...{ id, kind: "command", status: "passed", result: { exitCode: 0, timedOut: false } },
    })),
  });

async function fixture(checks?: Parameters<typeof workExecutionFixture>[1]) {
  const f = await workExecutionFixture(1, checks);
  open.push(f);
  await seed(f.db, (q) =>
    q.orm.update(q.t.runner).set({ lastSeenAt: f.clock.now() + 60 * 60_000 }),
  );
  const sessionPath = join(f.root, "session.json");
  /* Why: What Closeout does each time it starts over, on one control plane. */
  const evaluate = (more: Partial<Input> = {}, head = HEAD) => {
    const { artifacts, results } = f.main;
    return runRepositoryChecks(
      {
        ...{ store: f.db, now: () => f.clock.now(), sessionPath },
        async assertCurrent() {},
        async ready() {},
        read: (at) => readRunnerCommand(f.db, { results, artifacts }, at),
        need: async () => null,
        toolchain: async () => ({}),
      },
      {
        ...{ itemId: f.item.id, branch: "paws/item", base: BASE, head, policyDigest: "p" },
        key: "ENG-1",
      },
      {
        ...{ part: "all", fromCi: [], carried: [], rulesFirst: true, checkoutExclusions: [] },
        ...{ rulecheckScheduled: false, rulecheckMode: "shadow", ...more },
      },
    );
  };
  const next = async () => {
    const command = await waitFor(async () => {
      await f.main.pass();
      f.clock.advance(1_000);
      const [waiting] = (await f.commands()).filter(({ type }) => type === "checks");
      return waiting?.type === "checks" ? waiting : null;
    });
    return { command: command!, token: (await f.take(command!)).token };
  };
  const answer = async (more: Partial<RunnerResult>) => {
    const { command, token } = await next();
    await f.submit(command, token, more);
    return command;
  };
  const states = async () =>
    (
      await f.db.run((q) =>
        q.all(
          q.orm
            .select()
            .from(q.t.execution)
            .where(ne(q.t.execution.key, `turn:${f.item.id}`))
            .orderBy(q.t.execution.createdAt),
        ),
      )
    ).map(({ state }) => state);
  const saved = () =>
    existsSync(sessionPath) ? (readFileSync(sessionPath, "utf8") as string) : null;
  return { ...f, evaluate, next, answer, states, saved };
}

test("the checks of a repository are one command without an agent, and its report is saved once", async () => {
  const f = await fixture();
  const input = { fromCi: ["test"], carried: ["lint"], route: ROUTE };
  await expect(f.evaluate(input)).rejects.toThrow(CloseoutWaiting);
  await expect(f.evaluate(input)).rejects.toThrow(CloseoutWaiting);
  const command = await f.answer({ closeoutReport: report("typecheck") });
  expect(command).toMatchObject({
    ...{ type: "checks", closeoutRulesFirst: true, rulecheckMode: "shadow", closeoutRoute: ROUTE },
    ...{ fromCi: ["test"], carried: ["lint"], repository: { baseSha: HEAD, mainSha: BASE } },
  });
  for (const key of ["profile", "account", "prompt"]) expect(key in command).toBe(false);
  expect(await f.evaluate(input)).toBeUndefined();
  expect(f.saved()).toContain("typecheck");
  expect(await f.states()).toEqual(["done"]);
});

test("what CI has said since then doesn't start the checks again, and a result it lost does", async () => {
  const f = await fixture();
  await expect(f.evaluate({ fromCi: ["test"] })).rejects.toThrow(CloseoutWaiting);
  await expect(f.evaluate({ fromCi: ["test", "lint"] })).rejects.toThrow(CloseoutWaiting);
  expect((await f.answer({ closeoutReport: report("lint") })).fromCi).toEqual(["test"]);
  expect(await f.evaluate({ fromCi: ["test", "lint"] })).toBeUndefined();
  await expect(f.evaluate({ fromCi: [] })).rejects.toThrow(CloseoutWaiting);
  expect((await f.answer({ closeoutReport: report("lint", "test") })).fromCi).toBeUndefined();
  expect(await f.evaluate({ fromCi: [] })).toBeUndefined();
  expect(await f.states()).toEqual(["done", "done"]);
});

test("a changed route or a new commit ends the command that runs, and the checks start again", async () => {
  const f = await fixture();
  await expect(f.evaluate({ route: ROUTE })).rejects.toThrow(CloseoutWaiting);
  const old = await f.next();
  const widened = { ...ROUTE, maxFiles: 4 };
  await expect(f.evaluate({ route: widened })).rejects.toThrow(CloseoutWaiting);
  expect(await f.states()).toEqual(["cancelled", "waiting"]);
  await f.submit(old.command, old.token, { closeoutReport: report("old") }).catch(() => null);
  await f.confirmStopped(old.command);
  f.clock.advance(20_000);
  expect((await f.next()).command.closeoutRoute).toEqual(widened);
  expect(f.saved()).toBeNull();
  const candidate = { itemId: f.item.id, sha: NEXT_HEAD, branch: "paws/item" };
  await recordItemCandidate(f.db, { ...candidate, recordedAt: f.clock.now() });
  expect(await f.states()).toEqual(["cancelled", "cancelled"]);
});

test("a command without a result says why, and a person's retry runs the checks again", async () => {
  const f = await fixture();
  await expect(f.evaluate()).rejects.toThrow(CloseoutWaiting);
  await f.answer({ errorMessage: "The disk is full." });
  expect(await f.evaluate()).toBe("The disk is full.");
  expect(await f.evaluate()).toBe("The disk is full.");
  await dropRepositoryChecks(
    { store: f.db, now: () => f.clock.now() },
    f.item.id,
    "Closeout has its verdict.",
  );
  await expect(f.evaluate()).rejects.toThrow(CloseoutWaiting);
  await f.answer({ closeoutReport: report("test") });
  expect(await f.evaluate()).toBeUndefined();
  expect(await f.states()).toEqual(["failed", "done"]);
});

test("the steps of the checks are saved while nobody waits in memory", async () => {
  const f = await fixture();
  const identity = {
    ...{ taskId: "ENG-1", base: BASE, head: HEAD, policyDigest: "p", policyPath: null },
  };
  await ensureCloseoutProgress(f.db, f.item.id, identity, f.clock.now(), true);
  await expect(f.evaluate()).rejects.toThrow(CloseoutWaiting);
  const { command, token } = await f.next();
  const step = { id: "lint", head: HEAD, kind: "command" as const, command: "bun lint" };
  const attempt = { attempt: 1, maxAttempts: null };
  const at = { runnerId: f.runnerId, runId: command.runId, generation: 1, token };
  await f.main.work.event({
    ...{ ...at, sequence: 1 },
    event: { type: "closeout", progress: { ...step, type: "started", ...attempt } },
  });
  const steps = async () =>
    (await listCloseoutProgress(f.db)).flatMap((progress) => progress.steps);
  expect(await steps()).toMatchObject([{ id: "lint", state: "running" }]);
  const result = { state: "failed" as const, exitCode: 1, durationMs: 5, timedOut: false };
  const output = { stdout: "", stderr: "", truncated: false };
  await f.main.work.event({
    ...{ ...at, sequence: 2 },
    event: {
      type: "closeout",
      progress: { ...step, ...result, ...output, ...attempt, type: "finished" },
    },
  });
  expect(await steps()).toMatchObject([{ id: "lint", state: "failed" }]);
});

test("checks without a free runner show what they wait for until they are sent", async () => {
  const f = await fixture();
  await seed(f.db, (q) =>
    q.orm.update(q.t.runner).set({ status: "paused" }).where(eq(q.t.runner.id, f.runnerId)),
  );
  const waits = () => f.db.run((q) => listWaitsSteps(q, [f.item.id]));
  await expect(f.evaluate()).rejects.toThrow(CloseoutWaiting);
  await f.main.pass();
  expect(await f.states()).toEqual(["waiting"]);
  expect(await waits()).toMatchObject([{ reason: "task_runner" }]);
  await seed(f.db, (q) =>
    q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, f.runnerId)),
  );
  f.clock.advance(10_000);
  await f.next();
  expect(await waits()).toEqual([]);
});

test("run secrets go only to the work's own VM", async () => {
  const secrets = { fileId: 0, targets: ["PRIVATE"] } as never;
  const f = await fixture({ inputs: async () => ({ secrets }) });
  await seed(f.db, (q) => q.orm.update(q.t.issueVm).set({ state: "asleep" }));
  await expect(f.evaluate()).rejects.toThrow(CloseoutWaiting);
  await f.main.pass();
  expect(await f.evaluate()).toBe("Run secrets require an isolated issue VM.");
});
