import { afterEach, expect, test } from "bun:test";
import { stringify } from "yaml";
import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindWorkItemRepository,
  getRunProfileSteps,
  getWorkItem,
  insertQueuedItem,
  saveTaskClassificationSteps,
  syncSteps,
  type StoredTaskClassification,
  type WorkItemRecord,
} from "../src/db";
import type { AgentPresets, AgentProfile } from "../src/config";
import { setJournalSink } from "../src/journal";
import { Orchestrator } from "../src/loop";
import type { IssueVmPlacementState } from "../src/loop/issue-vm-placement";
import { parseRepositoryConfig } from "../src/repository-config";

const implementer = { agent: "claude", model: "opus" } as const;
const reviewer = { agent: "codex", model: "gpt" } as const;
const small = { agent: "codex", model: "mini" } as const;
const estimate = { paths: ["infra/a.tf"], files: 1, lines: 12, confident: true };
const rule = { name: "infra", preset: "small", paths: ["infra/**"], max_files: 2, max_lines: 40 };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture(
  options: {
    presets?: AgentPresets;
    routing?: (typeof rule & { checks?: string })[];
    highRiskPaths?: string[];
    classification?: StoredTaskClassification | null;
    sibling?: boolean;
    refuse?: string;
    implementer?: AgentProfile;
    reviewer?: AgentProfile;
    catalogs?: { agent: AgentProfile["agent"]; models: { id: string }[]; defaultModel: string }[];
  } = {},
) {
  const { db, close } = await tempStore();
  const root = tempHome();
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  cleanups.push(async () => {
    restore();
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  const file = () => {
    const merge = options.highRiskPaths && { high_risk_paths: options.highRiskPaths };
    const agents = {
      implementer: options.implementer ?? implementer,
      reviewer: options.reviewer ?? reviewer,
      presets: options.presets ?? { small: { implementer: small, reviewer } },
      routing: options.routing ?? [rule],
    };
    return stringify(
      { version: 1, ...(merge ? { merge } : {}), agents },
      { aliasDuplicateObjects: false },
    );
  };
  const clock = new FakeClock(1000);
  const orchestrator = new Orchestrator({
    store: db,
    pawsRoot: root,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    ...(options.catalogs ? { modelCatalogs: () => syncSteps(() => options.catalogs!) } : {}),
    itemRunners: () => syncSteps(() => ({ missing: "discard" })),
    readRepositoryConfig: async () => parseRepositoryConfig(file()),
    repositoryProfile: (_q, _id, _role, profile) =>
      syncSteps(() =>
        options.refuse && profile.model === "mini" ? options.refuse : (profile as AgentProfile),
      ),
  });
  const item = await insertQueuedItem(db, { id: "item-1", now: 1000 });
  await bindWorkItemRepository(db, item.id, {
    owner: "acme",
    repo: "infra",
    remoteUrl: "https://github.com/acme/infra.git",
  });
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ taskKey: "task-1" }).where(eq(q.t.workItem.id, item.id)),
  );
  if (options.sibling) {
    await insertQueuedItem(db, { id: "item-2", now: 1000 });
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ delegationId: item.delegationId })
        .where(eq(q.t.workItem.id, "item-2")),
    );
  }
  if (options.classification !== null)
    await db.run((q) =>
      saveTaskClassificationSteps(
        q,
        "task-1",
        options.classification ?? { mode: "code", estimate },
      ),
    );
  const internal = orchestrator as unknown as {
    ensureRun(item: WorkItemRecord, fresh?: boolean): Promise<{ id: string }>;
    saveProfileSnapshot(runId: string, snapshot: object): Promise<void>;
    readRepositoryAdmission(item: WorkItemRecord): Promise<void>;
    admissionProfilesSteps: IssueVmPlacementState["admissionProfilesSteps"];
  };
  const start = async (fresh = false) => {
    const run = await internal.ensureRun((await getWorkItem(db, item.id))!, fresh);
    return {
      id: run.id,
      snapshot: (await db.run((q) => getRunProfileSteps(q, run.id))) as {
        profiles: { implementer: AgentProfile; reviewer: AgentProfile };
        sources: Record<string, string>;
        route?: Record<string, unknown>;
        checksRoute?: Record<string, unknown>;
        profileThoughts?: string[];
      },
    };
  };
  return {
    start,
    async admission() {
      const queued = (await getWorkItem(db, item.id))!;
      await internal.readRepositoryAdmission(queued);
      return db.run((q) => internal.admissionProfilesSteps(q, queued));
    },
    save: (runId: string, snapshot: object) => internal.saveProfileSnapshot(runId, snapshot),
    lines: () => lines.filter((line) => /^(route|repository profile)/.test(line)),
  };
}

test("a confident small estimate routes the implementer and leaves the reviewer", async () => {
  const f = await fixture();
  const { id, snapshot } = await f.start();
  expect(snapshot.profiles.implementer).toMatchObject(small);
  expect(snapshot.profiles.reviewer).toMatchObject(reviewer);
  expect(snapshot.sources).toEqual({ implementer: "route", reviewer: "repository" });
  expect(snapshot.route).toMatchObject({
    name: "infra",
    preset: "small",
    unrouted: implementer,
  });
  const again = await f.start();
  expect(again.id).toBe(id);
  expect(again.snapshot.profiles.implementer).toMatchObject(small);
  expect(f.lines()).toEqual(["route item=item-1 rule=infra preset=small checks=default"]);
});

test("a VM checks a routing rule's agent that Paws couldn't use yet", async () => {
  const refused = await fixture({ refuse: "no usable agent account" });
  expect(await refused.admission()).toMatchObject({ implementer, reviewer, refusedRoute: small });
  const routed = await (await fixture()).admission();
  expect(routed).toMatchObject({ implementer: small, reviewer });
  expect(routed).not.toHaveProperty("refusedRoute");
});

test("a scope restart keeps the unrouted pair after main drops it", async () => {
  const declared = { agent: "opencode", model: "big" } as const;
  const options: Parameters<typeof fixture>[0] = { implementer: declared };
  const f = await fixture(options);
  const { id, snapshot } = await f.start();
  await f.save(id, {
    ...snapshot,
    routeDisabled: "scope_exceeded",
    routeExceeded: {
      runId: id,
      rule: "infra",
      reason: "3 files, over max_files 2.",
      implementer: declared,
      reviewer,
      sources: { implementer: "repository", reviewer: "repository" },
    },
  });
  options.implementer = implementer;
  const fresh = await f.start(true);
  expect(fresh.snapshot.profiles).toMatchObject({ implementer: declared, reviewer });
  expect(fresh.snapshot.route).toEqual({ none: "route infra disabled: scope exceeded" });
  expect((await f.start()).snapshot).toEqual(fresh.snapshot);
});

test("a route whose model resolves to the reviewer's gives no route", async () => {
  const f = await fixture({
    reviewer: { agent: "codex", model: null },
    catalogs: [{ agent: "codex", models: [{ id: "mini" }], defaultModel: "mini" }],
  });
  const { snapshot } = await f.start();
  expect(snapshot.profiles).toMatchObject({ implementer, reviewer: small });
  expect(snapshot.sources.implementer).toBe("repository");
  expect(snapshot.route).toEqual({ none: "the routed implementer matches the reviewer" });
});

test.each([
  ["a OpenCode reviewer's catalog default", true, "the routed implementer matches the reviewer"],
  ["an unknown reviewer model", false, "model unknown"],
] as const)("a route against %s gives no route", async (_name, withCatalog, reason) => {
  const fast = { agent: "opencode", model: "fast" } as const;
  const f = await fixture({
    reviewer: { agent: "opencode", model: null },
    presets: { small: { implementer: fast, reviewer } },
    ...(withCatalog
      ? { catalogs: [{ agent: "opencode", models: [{ id: "fast" }], defaultModel: "fast" }] }
      : {}),
  });
  const { snapshot } = await f.start();
  expect(snapshot.profiles.implementer).toMatchObject(implementer);
  expect(snapshot.sources.implementer).toBe("repository");
  expect(snapshot.route).toEqual({ none: reason });
});

test("a route beats the paws.yaml implementer", async () => {
  const f = await fixture({
    implementer: { agent: "opencode", model: "big" },
  });
  const { snapshot } = await f.start();
  expect(snapshot.profiles.implementer).toMatchObject(small);
  expect(snapshot.sources.implementer).toBe("route");
  expect(snapshot.route).toMatchObject({ unrouted: { agent: "opencode", model: "big" } });
  expect(snapshot.profileThoughts).toBeUndefined();
});

test.each([
  [
    "not confident",
    { classification: { mode: "code", estimate: { ...estimate, confident: false } } },
    "the scope estimate is not confident",
  ],
  ["a missing estimate", { classification: { mode: "code" } }, "the task has no scope estimate"],
  ["a missing classification", { classification: null }, "the task has no scope estimate"],
  [
    "siblings",
    { sibling: true },
    "the delegation has 1 other item, and the estimate covers all of them",
  ],
  [
    "a path under .agents/",
    {
      classification: { mode: "code", estimate: { ...estimate, paths: [".agents/x.yaml"] } },
      routing: [{ ...rule, paths: ["**"] }],
    },
    "infra: .agents/x.yaml is a high-risk path.",
  ],
  [
    "a merge.high_risk_paths path",
    { highRiskPaths: ["infra/**"] },
    "infra: infra/a.tf is a high-risk path.",
  ],
  [
    "a routed implementer equal to the reviewer",
    { presets: { small: { implementer: reviewer, reviewer: implementer } } },
    "the routed implementer matches the reviewer",
  ],
  [
    "a refused preset implementer",
    { refuse: "no usable agent account" },
    "no usable agent account",
  ],
] as const)("%s gives no route", async (_name, options, reason) => {
  const f = await fixture(options as Parameters<typeof fixture>[0]);
  const { snapshot } = await f.start();
  expect(snapshot.profiles.implementer).toMatchObject(implementer);
  expect(snapshot.sources.implementer).toBe("repository");
  expect(snapshot.route).toEqual({ none: reason });
  expect(f.lines()).toContain(`route item=item-1 none reason=${JSON.stringify(reason)}`);
});

test("a refused route posts a thought and a refusal line", async () => {
  const f = await fixture({ refuse: "no usable agent account" });
  const { snapshot } = await f.start();
  expect(snapshot.profileThoughts).toEqual([
    "`.agents/paws.yaml` routing rule infra asks for implementer codex mini; no usable agent account. Using claude opus.",
  ]);
  expect(f.lines()[0]).toStartWith(
    "repository profile refused item=item-1 role=implementer rule=infra",
  );
});

test("without routing rules the snapshot has no route", async () => {
  const f = await fixture({ routing: [] });
  const { snapshot } = await f.start();
  expect(snapshot.route).toBeUndefined();
  expect(f.lines()).toEqual([]);
});

test("work keeps its profile while the rule exists, and says so when the rule is gone", async () => {
  const options: NonNullable<Parameters<typeof fixture>[0]> = {
    routing: [{ ...rule, checks: "light" }],
  };
  const f = await fixture(options);
  expect((await f.start()).snapshot.checksRoute).toMatchObject({ name: "infra", checks: "light" });
  options.classification = null;
  options.routing = [{ ...rule, checks: "strict" }];
  const kept = await f.start(true);
  expect(kept.snapshot.checksRoute).toMatchObject({ checks: "strict" });
  options.routing = [];
  const gone = await f.start(true);
  expect(gone.snapshot.checksRoute).toBeUndefined();
  expect(gone.snapshot.profileThoughts?.join()).toContain(
    "so the profile strict no longer applies to this work",
  );
  expect((await f.start(true)).snapshot.profileThoughts).toBeUndefined();
});
