import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { writeAgentSettings } from "./fixture-agent-defaults";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { FakeClock, JOB_KIND, type RiskClassification } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindWorkItemRepository,
  getRunProfileSteps,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  saveTaskClassification,
  syncSteps,
  type WorkItemRecord,
} from "../src/db";
import { loadSettings, useMemorySettings, type AgentProfile } from "../src/config";
import { setJournalSink } from "../src/journal";
import { createFakeTracker } from "../src/linear";
import { Orchestrator } from "../src/loop";
import { parseRepositoryConfig } from "../src/repository-config";

const implementer = { agent: "claude", model: "opus" } as const;
const reviewer = { agent: "codex", model: "gpt" } as const;
const small = { agent: "codex", model: "mini" } as const;
const repository = {
  owner: "acme",
  repo: "infra",
  remoteUrl: "https://github.com/acme/infra.git",
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

type Snapshot = {
  profiles: { implementer: AgentProfile; reviewer: AgentProfile };
  route?: Record<string, unknown>;
  routeDisabled?: string;
  routeExceeded?: Record<string, unknown>;
};

type Change = {
  base: string;
  head: string;
  changed: string[] | null;
  risk: RiskClassification | null;
};

async function fixture(routing = true, agents = "") {
  const { db, close } = await tempStore();
  const root = tempHome();
  const dir = tempHome();
  const settings = useMemorySettings(root);
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  cleanups.push(async () => {
    restore();
    settings.release();
    await close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  await writeAgentSettings(root, {
    defaults: { implementer, reviewer },
    presets: { small: { implementer: small, reviewer } },
  });
  const clock = new FakeClock(1000);
  const yaml = routing
    ? `agents:\n${agents}  routing:\n    - { name: infra, preset: small, paths: ["infra/**"], max_files: 2, max_lines: 40 }\n`
    : "";
  const orchestrator = new Orchestrator({
    tracker: createFakeTracker(),
    store: db,
    pawsRoot: root,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    readRepositoryConfig: async () => parseRepositoryConfig(`version: 1\n${yaml}`),
    repositoryProfile: (_q, _id, _role, profile) => syncSteps(() => profile as AgentProfile),
  });
  const item = await insertQueuedItem(db, { id: "item-1", now: 1000 });
  await bindWorkItemRepository(db, item.id, repository);
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ taskKey: "task-1" }).where(eq(q.t.workItem.id, item.id)),
  );
  await saveTaskClassification(db, "task-1", {
    mode: "code",
    estimate: { paths: ["infra/a.tf"], files: 1, lines: 12, confident: true },
  });
  const internal = orchestrator as unknown as {
    ensureRun(item: WorkItemRecord, fresh?: boolean): Promise<{ id: string }>;
    classifyRisk(
      ...args: [WorkItemRecord, string, typeof repository, unknown, AbortSignal, string]
    ): Promise<Omit<Change, "base" | "head">>;
    routeScopeReturned(
      item: WorkItemRecord,
      worktree: string,
      binding: typeof repository,
      change: Change,
    ): Promise<boolean>;
    selectRunProfiles(
      ...args: [string, unknown, undefined, unknown, Snapshot, boolean]
    ): Promise<Snapshot>;
    saveProfileSnapshot(runId: string, snapshot: Snapshot): Promise<void>;
  };
  const snapshot = async (runId: string) =>
    (await db.run((q) => getRunProfileSteps(q, runId))) as Snapshot;
  const start = async (fresh = false) => {
    const run = await internal.ensureRun((await getWorkItem(db, item.id))!, fresh);
    return snapshot(run.id);
  };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", dir, ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "paws-test@example.com");
  git("config", "user.name", "Paws Test");
  const commit = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "change");
    return git("rev-parse", "HEAD");
  };
  const publish = async (
    baseFiles: Record<string, string>,
    headFiles: Record<string, string>,
    override?: Partial<Change>,
  ) => {
    const base = commit(baseFiles);
    const head = commit(headFiles);
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "merge_queue" }).where(eq(q.t.workItem.id, item.id)),
    );
    const current = (await getWorkItem(db, item.id))!;
    const classified = await internal.classifyRisk(
      current,
      dir,
      repository,
      { sha: head, baseSha: base },
      new AbortController().signal,
      head,
    );
    const runId = current.currentRunId!;
    const returned = await internal.routeScopeReturned(current, dir, repository, {
      base,
      head,
      ...classified,
      ...override,
    });
    const jobs = await listJobs(db);
    return {
      returned,
      state: (await getWorkItem(db, item.id))!.state,
      resume: jobs.find((job) => job.queue === JOB_KIND.resume)?.payload,
      ended: await snapshot(runId),
    };
  };
  const runIdOf = async () => (await getWorkItem(db, item.id))!.currentRunId!;
  const refresh = async (previous: Snapshot) => {
    const runId = (await getWorkItem(db, item.id))!.currentRunId!;
    await internal.saveProfileSnapshot(runId, previous);
    const next = await internal.selectRunProfiles(
      item.id,
      loadSettings(root),
      undefined,
      parseRepositoryConfig(`version: 1\n${yaml}`),
      previous,
      true,
    );
    await internal.saveProfileSnapshot(runId, { ...previous, ...next });
    return snapshot(runId);
  };
  return {
    start,
    publish,
    refresh,
    save: async (next: Snapshot) => internal.saveProfileSnapshot(await runIdOf(), next),
    runId: async () => (await getWorkItem(db, item.id))!.currentRunId!,
    lines: () => lines.filter((line) => line.startsWith("route")),
  };
}

const lines = (count: number) => Array.from({ length: count }, (_, i) => `${i}\n`).join("");

test("a routed item whose diff fits publishes normally", async () => {
  const f = await fixture();
  expect((await f.start()).profiles.implementer).toMatchObject(small);
  const result = await f.publish({ "README.md": "a\n" }, { "infra/a.tf": lines(12) });
  expect(result.returned).toBe(false);
  expect(result.state).toBe("merge_queue");
  expect(result.ended.routeDisabled).toBeUndefined();
  expect(f.lines().some((line) => line.startsWith("route exceeded"))).toBe(false);
});

test.each([
  [
    "more files than max_files",
    { "infra/a.tf": "a\n", "infra/b.tf": "b\n", "infra/c.tf": "c\n" },
    {},
    "3 files, over max_files 2.",
  ],
  ["more lines than max_lines", { "infra/a.tf": lines(41) }, {}, "41 lines, over max_lines 40."],
  ["a path outside the route", { "src/a.ts": "a\n" }, {}, "src/a.ts is outside the route's paths."],
  [
    "a path in .paws/high-risk-paths at the base",
    { "infra/secret.tf": "a\n" },
    { ".paws/high-risk-paths": "infra/secret.tf\n" },
    "infra/secret.tf is a high-risk path.",
  ],
  [
    "a change git can't count",
    { "infra/a.tf": "a\n" },
    { ".gitattributes": "infra/** -diff\n" },
    "The changed lines could not be read.",
  ],
] as const)("%s restarts on the unrouted implementer", async (_name, head, base, reason) => {
  const f = await fixture();
  await f.start();
  const result = await f.publish({ "README.md": "a\n", ...base }, head);
  expect(result.returned).toBe(true);
  expect(result.state).toBe("queued");
  expect(result.resume).toMatchObject({ reason: "review", freshRun: true });
  expect(String((result.resume as { handoff: string }).handoff)).toContain(
    `routing rule infra: ${reason}`,
  );
  expect(result.ended.routeDisabled).toBe("scope_exceeded");
  expect(f.lines()).toContain(
    `route exceeded item=item-1 rule=infra reason=${JSON.stringify(reason)}`,
  );
  const next = await f.start(true);
  expect(next.profiles).toMatchObject({ implementer, reviewer });
  expect(next.route).toEqual({ none: "route infra disabled: scope exceeded" });
  expect(next.routeDisabled).toBe("scope_exceeded");
  const retried = await f.start(true);
  expect(retried.profiles.implementer).toMatchObject(implementer);
  expect(retried.route).toEqual({ none: "route infra disabled: scope exceeded" });
  expect(retried.routeDisabled).toBe("scope_exceeded");
});

test("an unclassified risk restarts", async () => {
  const f = await fixture();
  await f.start();
  const result = await f.publish(
    { "README.md": "a\n" },
    { "infra/a.tf": "a\n" },
    { risk: null, changed: null },
  );
  expect(result.returned).toBe(true);
  expect(result.resume).toMatchObject({ reason: "review", freshRun: true });
  expect(f.lines()).toContain(
    `route exceeded item=item-1 rule=infra reason=${JSON.stringify("The change's risk is unclassified.")}`,
  );
});

test("an unrouted item is never checked", async () => {
  const f = await fixture(false);
  expect((await f.start()).route).toBeUndefined();
  const result = await f.publish({ "README.md": "a\n" }, { "src/a.ts": lines(500) });
  expect(result.returned).toBe(false);
  expect(result.state).toBe("merge_queue");
  expect(f.lines()).toEqual([]);
});

test("a recorded scope decision survives a refresh and restarts without measuring again", async () => {
  const f = await fixture();
  const first = await f.start();
  const routeExceeded = {
    runId: await f.runId(),
    rule: "infra",
    reason: "41 lines, over max_lines 40.",
  };
  const refreshed = await f.refresh({
    ...first,
    routeExceeded: { ...routeExceeded, implementer, reviewer },
  });
  expect(refreshed.route).toEqual({ none: "route infra disabled: scope exceeded" });
  expect(refreshed.routeDisabled).toBe("scope_exceeded");
  const result = await f.publish({ "README.md": "a\n" }, { "infra/a.tf": "a\n" });
  expect(result.returned).toBe(true);
  expect(String((result.resume as { handoff: string }).handoff)).toContain(routeExceeded.reason);
  const next = await f.start();
  expect(next.routeExceeded?.runId).toBe(routeExceeded.runId);
  expect(await f.runId()).not.toBe(routeExceeded.runId);
  expect(next.profiles).toMatchObject({ implementer, reviewer });
});

test("repository profiles keep their source after the scope restart, so a refresh keeps them", async () => {
  const pair = {
    implementer: { agent: "grok", model: "big" },
    reviewer: { agent: "codex", model: "max" },
  };
  const f = await fixture(
    true,
    `  implementer: { agent: grok, model: big }\n  reviewer: { agent: codex, model: max }\n`,
  );
  expect((await f.start()).profiles).toMatchObject({ implementer: small, reviewer: pair.reviewer });
  const result = await f.publish({ "README.md": "a\n" }, { "src/a.ts": "a\n" });
  expect(result.returned).toBe(true);
  const next = await f.start(true);
  expect(next.profiles).toMatchObject(pair);
  const refreshed = await f.refresh(next);
  expect(refreshed.profiles).toMatchObject(pair);
  expect(refreshed.route).toEqual({ none: "route infra disabled: scope exceeded" });
});

test("a refresh that refuses the route still checks the run's candidate against it", async () => {
  const f = await fixture();
  const first = await f.start();
  await f.save({ ...first, profiles: { implementer, reviewer }, route: { none: "refused" } });
  const result = await f.publish({ "README.md": "a\n" }, { "src/a.ts": "a\n" });
  expect(result.returned).toBe(true);
  expect(result.ended.routeDisabled).toBe("scope_exceeded");
});
