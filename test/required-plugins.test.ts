import { bindingName } from "../src/plugin-settings";
import { TEST_AGENTS } from "./agent-facts";
import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createFakeGitReader, neededStages, type NeededStage } from "../src/closeout-spec";
import { FakeClock } from "../src/core";
import {
  getPolicyOutageSteps,
  getWorkItem,
  insertIssueVmSteps,
  JobLoop,
  latestItemIssueVmSteps,
  OutboxDispatcher,
  postgresDb,
  replaceSecretSteps,
  setWorkspacePluginSwitchSteps,
  syncSteps,
  type WorkItemRecord,
} from "../src/db";
import { createExtensions } from "../src/extensions";
import { Orchestrator } from "../src/loop";
import type { VerifyRegistration } from "../src/loop/verify-stages";
import type { IssueVmPlacementState } from "../src/loop/issue-vm-placement";
import { placeAndReportIssueVmSteps } from "../src/loop/issue-vm-placement";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type PluginDefinition,
  type SecretsProvider,
} from "../src/plugins";
import { getQuestion } from "../src/questions";
import { readMirrorRepositoryConfig } from "../src/repository-config";
import { agentsYaml } from "./fixture-agents";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { signInFixtureRunner } from "./pglite-fixtures";
import { savePluginValues } from "./plugin-values";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const settings = {
  schemaVersion: 1,
  scope: "workspace",
  schema: {
    type: "object",
    properties: { team: { type: "string" }, area: { type: "string" } },
    required: ["team", "area"],
  },
  secrets: [{ id: "login", credentialKind: "service", label: "Login" }],
} as const;
const common = {
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1.0.0",
  needs: [],
  settings,
} as const;
const agent = definePlugin({ ...common, kind: "agent-provider", name: "claude" });
const sentry = definePlugin({ ...common, kind: "extension", name: "sentry" });
const other = definePlugin({
  ...common,
  kind: "extension",
  name: "other",
  settings: { ...settings, repoOverrideKeys: ["team"] },
});
const vault = definePlugin({ ...common, kind: "secrets-provider", name: "vault" });
const provider: SecretsProvider = {
  definition: vault,
  references: ["vault://"],
  resolve: async () => ({ values: {}, missing: [] }),
};
const audit = {
  plugin: {
    definition: definePlugin({ ...common, kind: "extension", name: "verify-audit" }),
    check: { phase: "verify" },
  },
} as unknown as VerifyRegistration;

const SECRETS =
  "secrets:\n  provider: secrets-provider:vault\n  values:\n    KEY: vault://team/key\n";

async function fixture(
  options: {
    yaml?: string;
    plugins?: PluginDefinition[];
    providers?: SecretsProvider[];
    needed?: NeededStage[];
    stages?: VerifyRegistration[];
  } = {},
) {
  const { db: opened, close } = await tempStore();
  const db = postgresDb(opened.orm, TEST_AGENTS);
  const root = tempHome();
  cleanups.push(async () => {
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  const { workspace, userId, queue, pair } = await workspaceWithRunners(db);
  await queue("work");
  const file = await readMirrorRepositoryConfig(
    "sample",
    createFakeGitReader({ ".agents/paws.yaml": agentsYaml() + (options.yaml ?? "") }),
  );
  const clock = new FakeClock(NOW);
  const orchestrator = new Orchestrator({
    store: db,
    pawsRoot: root,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    itemRunners: () => syncSteps(() => ({ missing: "discard" })),
    readRepositoryConfig: async () => file,
    pluginHost: { installations: (options.plugins ?? []).map((definition) => ({ definition })) },
    extensions: createExtensions(db, root, options.providers ?? []),
    ...(options.stages ? { verifyStages: options.stages } : {}),
    issueVm: function* (q, itemId, now, opts) {
      if (opts?.create === false) return { wait: "Waiting for its issue VM" };
      yield* insertIssueVmSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        itemId,
        provider: "boat",
        now,
      });
      return { wait: "Waiting for its issue VM" };
    },
  });
  const internal = orchestrator as unknown as {
    readRepositoryAdmission(item: WorkItemRecord): Promise<void>;
    issueVmPlacementState(): IssueVmPlacementState;
    neededStages: Map<string, { commit: string; stages: NeededStage[] }>;
    ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
    checkRunProfiles(item: WorkItemRecord, runId: string): Promise<boolean>;
    dispatch(): Promise<void>;
    repositoryPasses: Set<Promise<void>>;
  };
  const item = async () => (await getWorkItem(db, "work"))!;
  const vm = () => db.run((q) => latestItemIssueVmSteps(q, "work"));
  let revision = 0;
  return {
    internal,
    item,
    vm,
    save: (definition: PluginDefinition, values: Record<string, string>) =>
      savePluginValues(db, definition, workspace.id, values),
    async bind({ kind, name }: PluginDefinition) {
      const secret = bindingName(workspace.id, `${kind}:${name}`, "login", "service");
      await db.run((q) => replaceSecretSteps(q, secret, "sealed", 0));
    },
    async turn(id: string, enabled: boolean) {
      const saved = await db.transaction((q) =>
        setWorkspacePluginSwitchSteps(
          q,
          { workspaceId: workspace.id, userId },
          { id, enabled, expectedRevision: revision++ },
          NOW,
        ),
      );
      expect(saved).toMatchObject({ status: 200 });
    },
    /* Why: The scheduler's own look at the queue. The first one reads the repository's file, and the next one places. */
    async schedule() {
      const runner = await pair("mac");
      await signInFixtureRunner(db, runner, "codex");
      await internal.dispatch();
      await Promise.all(internal.repositoryPasses);
      await internal.dispatch();
      const outage = await db.run((q) => getPolicyOutageSteps(q, "pmdroid/paws-app"));
      const question = outage?.questionId ? await getQuestion(db, outage.questionId) : null;
      return { error: outage?.error, question: question?.body, placed: (await vm()) !== null };
    },
    /* Why: What the queue does with waiting work. It answers why nothing starts, and a machine exists only when nothing does. */
    async place() {
      const work = await item();
      await internal.readRepositoryAdmission(work);
      if (options.needed)
        internal.neededStages.set("pmdroid/paws-app", {
          commit: file.mainCommit!,
          stages: options.needed,
        });
      const state = internal.issueVmPlacementState();
      let blocked = null as string | null;
      await db.run((q) =>
        state.admissionProfilesSteps(q, work, (reason) => {
          blocked = reason;
        }),
      );
      await db.transaction((q) => placeAndReportIssueVmSteps(state, q, "work"));
      expect((await vm()) !== null).toBe(blocked === null);
      return blocked;
    },
  };
}

const both = { team: "blue", area: "eu" };
const notSetUp = (name: string) =>
  `${name} isn't set up. An admin can finish it under Workspace › Plugins.`;
const fromVault = (reason: string) =>
  `This repository's secrets come from the vault plugin, ${reason} under Workspace › Plugins.`;

test("work waits without a machine until the settings and the secret of its agent are there", async () => {
  const f = await fixture({ plugins: [agent] });
  expect(await f.place()).toBe(notSetUp("Claude"));
  await f.save(agent, { team: "blue" });
  expect(await f.place()).toBe(notSetUp("Claude"));
  await f.save(agent, both);
  expect(await f.place()).toBe(notSetUp("Claude"));
  await f.bind(agent);
  expect(await f.place()).toBeNull();
});

test("an extension that nothing depends on never holds work, whatever is missing", async () => {
  for (const values of [null, { team: "blue" }, both]) {
    const f = await fixture({ plugins: [sentry], yaml: "plugins: [sentry]\n" });
    if (values) await f.save(sentry, values);
    expect(await f.place()).toBeNull();
    const run = await f.internal.ensureRun(await f.item());
    expect(await f.internal.checkRunProfiles(await f.item(), run.id)).toBe(true);
  }
  const off = await fixture({ plugins: [sentry] });
  await off.turn("extension:sentry", false);
  expect(await off.place()).toBeNull();
});

test.each([
  ["area", 'extension:other forbidden repository override "area"'],
  ["typo", 'extension:other unknown setting "typo"'],
])("a repository's bad plugin key %s holds work, set up or not", async (key, reason) => {
  const yaml = (name: string) => `plugin_settings:\n  extension:other:\n    ${name}: red\n`;
  for (const ready of [false, true]) {
    const bad = await fixture({ plugins: [other], yaml: yaml(key) });
    if (ready) await bad.save(other, both);
    const held = await bad.schedule();
    expect(held).toMatchObject({ error: reason, placed: false });
    expect(held.question).toContain(`(${reason})`);
    const good = await fixture({ plugins: [other], yaml: yaml("team") });
    if (ready) await good.save(other, both);
    expect(await good.schedule()).toMatchObject({ error: undefined, placed: true });
    const run = await good.internal.ensureRun(await good.item());
    expect(await good.internal.checkRunProfiles(await good.item(), run.id)).toBe(true);
  }
});

test("work waits without a machine until the plugin with its repository's secrets is ready", async () => {
  const gone = await fixture({ yaml: SECRETS });
  expect(await gone.place()).toBe(fromVault("which isn't running. An admin can install or fix it"));
  const f = await fixture({ yaml: SECRETS, providers: [provider] });
  const unfinished = fromVault("which isn't set up. An admin can finish it");
  expect(await f.place()).toBe(unfinished);
  await f.save(vault, { team: "blue" });
  expect(await f.place()).toBe(unfinished);
  await f.save(vault, both);
  expect(await f.place()).toBe(unfinished);
  await f.bind(vault);
  await f.turn("secrets-provider:vault", false);
  expect(await f.place()).toBe(
    fromVault("which is turned off for this workspace. An admin can turn it on"),
  );
  await f.turn("secrets-provider:vault", true);
  expect(await f.place()).toBeNull();
});

test("a Closeout check whose plugin is gone or off holds new work before it gets a machine", async () => {
  const needed = [{ check: "audit-check", stage: "verify-audit" }];
  const gone = await fixture({ needed, stages: [] });
  const missing = await gone.place();
  expect(missing).toContain("audit-check");
  expect(missing).toContain("An admin can install or fix it under Workspace › Plugins.");
  const f = await fixture({ needed, stages: [audit] });
  await f.turn("extension:verify-audit", false);
  expect(await f.place()).toContain("which is turned off for this workspace");
  await f.turn("extension:verify-audit", true);
  // Why: A check gets only what Closeout's file gives it, so its unset plugin settings hold nothing.
  expect(await f.place()).toBeNull();
});

test("a run that already has its machine waits for its agent and then goes on", async () => {
  const f = await fixture({ plugins: [agent] });
  const work = await f.item();
  await expect(f.internal.ensureRun(work)).rejects.toThrow(notSetUp("Claude"));
  await f.save(agent, both);
  await expect(f.internal.ensureRun(work)).rejects.toThrow(notSetUp("Claude"));
  await f.bind(agent);
  const run = await f.internal.ensureRun(work);
  expect(await f.internal.checkRunProfiles(await f.item(), run.id)).toBe(true);
});

test("only a plugin check that every change needs counts before the work starts", async () => {
  const policy = `specVersion: "0.1"
profiles:
  quick: { skip: [skipped] }
items:
  - { id: always, kind: verify-audit, gate: beforePR, config: {} }
  - { id: some, kind: verify-audit, gate: beforePR, paths: ["web/**"], config: {} }
  - { id: maybe, kind: verify-audit, gate: beforePR, optional: true, config: {} }
  - { id: skipped, kind: verify-audit, gate: beforePR, config: {} }
`;
  const read = (files: Record<string, string>) =>
    neededStages("sample", "a".repeat(40), createFakeGitReader(files));
  expect(await read({ ".agents/closeout.yaml": policy })).toEqual([
    { check: "always", stage: "verify-audit" },
  ]);
  expect(await read({ ".agents/closeout.yaml": "items: 3\n" })).toEqual([]);
  expect(await read({})).toEqual([]);
});
