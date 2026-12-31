import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  deletePluginPackageSteps,
  insertPluginPackageSteps,
  pluginPackagesSteps,
  type Db,
} from "../src/db";
import { startPaws } from "../src/index";
import { groupPluginChecks, runningPlugins } from "../src/doctor";
import {
  createFakeNpmRegistry,
  createPluginPackages,
  liveAgents,
  missingStage,
  pluginSetup,
  pluginsNeedRestart,
  pluginState,
  runPluginCli,
  shownPlugins,
  startInstalledPlugins,
} from "../src/plugin-packages";

import { migratedHome, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { installPackagedPlugin, packagedPluginVersion } from "./packaged-plugin";
import { tempStore } from "./pglite";

const pluginRows = (installed: { starts: Parameters<typeof runningPlugins>[0] }) =>
  groupPluginChecks({ rows: [], plugins: runningPlugins(installed.starts) }).map(
    ({ name, ok, detail }) => ({ name, ok, detail }),
  );

const NOW = Date.UTC(2026, 11, 25);
const stateOf = (
  installed: Awaited<ReturnType<typeof startInstalledPlugins>>,
  name: string,
  version: string,
) => {
  const started = installed.starts.get(name)?.find((entry) => entry.version === version);
  return pluginState(installed, name, version, started?.sha256 ?? "");
};

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
function folder(path: string) {
  const made = mkdtempSync(path);
  cleanups.push(() => rmSync(made, { recursive: true, force: true }));
  return made;
}

const NAME = "@acme/paws-tracker";
const connectedApp = (code: string) => code.replace("issue-provider", "connected-app");

const tracker = (version: string, before = "", id = "acme-tracker") => `
  ${before}
  export default () => ({
    label: "Acme",
    start() {}, callback() {}, disconnect() {}, provider() {},
    definition: {
      kind: "issue-provider", name: "${id}", apiVersion: 1,
      implementationVersion: "${version}", needs: [],
    },
  });`;

const checkPlugin = (id: string, change = "", needs: string[] = []) => `
  export default () => ({
    phase: "verify", run: async () => ({ kind: "pass", evidence: [] }),
    definition: {
      kind: "stage", name: "${id}", apiVersion: 1, implementationVersion: "1.0.0",
      needs: ${JSON.stringify(needs)},
    }, ${change}
  });`;

const extension = (id: string, change = "") => `
  export default () => ({
    check: { run: async () => ({ kind: "pass", evidence: [] }) },
    definition: {
      kind: "extension", name: "${id}", apiVersion: 1, implementationVersion: "1.0.0", needs: [],
      configSchema: true,
    }, ${change}
  });`;

async function store(
  db: Db,
  code: string,
  change: {
    package?: string;
    version?: string;
    id?: string;
    kind?: string;
    apiVersion?: number;
    needs?: string[];
    label?: string;
    settings?: unknown;
    hosts?: string[];
    check?: object;
  } = {},
  installedAt = NOW,
  stored = code,
) {
  const manifest = {
    format: 1,
    package: NAME,
    version: "1.0.0",
    id: "acme-tracker",
    kind: "issue-provider",
    label: "Acme",
    apiVersion: 1,
    needs: [],
    entry: "plugin.js",
    sha256: createHash("sha256").update(code).digest("hex"),
    ...change,
  };
  await db.run((q) =>
    insertPluginPackageSteps(q, {
      package: manifest.package,
      version: manifest.version,
      kind: manifest.kind,
      pluginId: manifest.id,
      manifest,
      integrity: "sha512-test",
      sha256: manifest.sha256,
      code: new TextEncoder().encode(stored),
      installedBy: "owner",
      installedAt,
    }),
  );
}

async function fixture() {
  const { db, close } = await tempStore();
  cleanups.push(() => close());
  const scratch = folder(join(tmpdir(), "paws-plugin-start-"));
  const start = (options: Partial<Parameters<typeof startInstalledPlugins>[0]> = {}) =>
    startInstalledPlugins({ store: db, folder: scratch, off: false, ...options });
  const versions = async () =>
    (await db.run(pluginPackagesSteps)).map(({ package: name, version }) => `${name}@${version}`);
  return { db, scratch, start, versions };
}

test("the newest version runs, and the older one goes once it has started", async () => {
  const { db, scratch, start, versions } = await fixture();
  await store(db, tracker("1.0.0"));
  await store(db, tracker("1.1.0"), { version: "1.1.0" }, NOW + 1);
  const installed = await start();
  expect(installed.issueSources.map(({ definition }) => definition.implementationVersion)).toEqual([
    "1.1.0",
  ]);
  expect(await versions()).toEqual([`${NAME}@1.1.0`]);
  expect(stateOf(installed, NAME, "1.1.0").state).toBe("running");
  expect(stateOf(installed, NAME, "2.0.0").state).toBe("waiting_for_restart");
  expect(readdirSync(scratch)).toEqual([]);
});

test("a plugin that was installed or removed since the start asks for a restart, a failed one doesn't", async () => {
  const { db, start } = await fixture();
  await store(db, tracker("1.0.0"));
  const other = "@acme/paws-other";
  await store(db, "throw new Error('broken');", { package: other, id: "acme-other" });
  const installed = await start();
  const stored = async () =>
    (await db.run(pluginPackagesSteps)).map((row) => ({
      manifest: { package: row.package, version: row.version, sha256: row.sha256 },
    }));
  expect(stateOf(installed, other, "1.0.0").state).toBe("failed");
  expect(pluginsNeedRestart(installed, await stored())).toBe(false);
  await store(db, tracker("1.1.0"), { version: "1.1.0" }, NOW + 1);
  expect(pluginsNeedRestart(installed, await stored())).toBe(true);
  expect(pluginsNeedRestart(await start({ off: true }), await stored())).toBe(false);
  await db.run((q) => deletePluginPackageSteps(q, other));
  const updated = await start();
  expect(pluginsNeedRestart(updated, await stored())).toBe(false);
  await db.run((q) => deletePluginPackageSteps(q, NAME));
  expect(pluginsNeedRestart(updated, await stored())).toBe(true);
});

const secretsPlugin = (id: string, references: unknown) => `
  export default () => ({
    references: ${JSON.stringify(references)}, async resolve() { return { values: {}, missing: [] }; },
    definition: {
      kind: "secrets-provider", name: "${id}", apiVersion: 1, implementationVersion: "1.0.0", needs: [],
    },
  });`;

test("two secrets plugins never read the same addresses, and Paws' own one goes first", async () => {
  const { db, start } = await fixture();
  const add = (id: string, references: unknown, at: number, name = `@acme/paws-${id}`) =>
    store(db, secretsPlugin(id, references), { package: name, id, kind: "secrets-provider" }, at);
  await add("1password", ["op://"], NOW, "@pmdroid/paws-plugin-1password");
  await add("copycat", ["op://"], NOW + 3);
  await add("vault", ["vault://", "kv://"], NOW + 2);
  await add("other-vault", ["kv://"], NOW + 1);
  const installed = await start();
  const names = installed.extensions!.map(({ definition }) => definition.name);
  expect(names).toEqual(["1password", "vault"]);
  const problem = (id: string) => installed.starts.get(`@acme/paws-${id}`)![0]!.problem;
  expect(problem("copycat")).toBe(
    'Another plugin, "1password", already reads secrets that start with op://. Remove one of the two.',
  );
  expect(problem("other-vault")).toContain('"vault", already reads secrets that start with kv://');
});

test.each([[[]], ["op://"], [["op"]], [["://"]], [[""]], [["OP://"]], [["op://team"]], [[5]]])(
  "a secrets plugin that declares the addresses %j doesn't start",
  async (references) => {
    const { db, start } = await fixture();
    await store(db, secretsPlugin("vault", references), { id: "vault", kind: "secrets-provider" });
    expect((await start()).starts.get(NAME)![0]!.problem).toBe(
      "The plugin is incomplete. Missing: references.",
    );
  },
);

test("an event plugin names its part of paws.yaml in small letters", async () => {
  const { db, start } = await fixture();
  const code = (part: string) => `export default () => ({
    repositoryEvent: ${part}, async codeHostEvent() { return []; },
    definition: {
      kind: "event-source", name: "nightly", apiVersion: 1, implementationVersion: "1.0.0", needs: [],
    },
  });`;
  const about = { id: "nightly", kind: "event-source" };
  await store(db, code('"nightly_failed"'), about);
  expect((await start()).starts.get(NAME)![0]!.problem).toBeNull();
  for (const wrong of ['"Nightly"', '"a.b"', '""', "null"]) {
    const { db: other, start: startOther } = await fixture();
    await store(other, code(wrong), about);
    expect((await startOther()).starts.get(NAME)![0]!.problem).toContain("repositoryEvent");
  }
});

const folderSetting = {
  schemaVersion: 1,
  scope: "workspace",
  schema: {
    type: "object",
    properties: { folder: { type: "string", title: "Folder" } },
    additionalProperties: false,
  },
  defaults: { folder: "costs" },
  repoOverrideKeys: [],
  secrets: [],
};

test("every installed plugin is listed once with its state, also when it doesn't run", async () => {
  const { db, start } = await fixture();
  const add = (name: string, code: string, change = {}, at = NOW) =>
    store(db, code, { package: name, id: name, label: name.toUpperCase(), ...change }, at);
  await add("good", tracker("1.0.0", "", "good"));
  await add("updated", tracker("1.0.0", "", "updated"));
  await add("updated", tracker("1.1.0", "throw 0;", "updated"), { version: "1.1.0" }, NOW + 1);
  await add("broken", "throw new Error('broken');", { kind: "exporter", settings: folderSetting });
  await add("odd", "throw new Error('broken');", {
    settings: { ...folderSetting, defaults: { folder: 5 } },
  });
  await add("leaving", tracker("1.0.0", "", "leaving"));
  const installed = await start();
  await add("late", tracker("1.0.0", "", "late"), {}, NOW + 2);
  await db.run((q) => deletePluginPackageSteps(q, "leaving"));
  const { list } = createPluginPackages({
    store: db,
    registry: createFakeNpmRegistry().registry,
  });
  const shown = shownPlugins(installed, await list());
  const rows = shown.plugins.map(({ id, version, state, runningVersion }) =>
    [id, version, state, runningVersion].join(" "),
  );
  expect(rows.toSorted()).toEqual([
    "exporter:broken 1.0.0 failed ",
    "issue-provider:good 1.0.0 running 1.0.0",
    "issue-provider:late 1.0.0 waiting_for_restart ",
    "issue-provider:odd 1.0.0 failed ",
    "issue-provider:updated 1.1.0 failed 1.0.0",
  ]);
  expect(shown.removed).toEqual(["issue-provider:leaving"]);
  const named = (name: string) => shown.plugins.find((plugin) => plugin.package === name)!;
  expect(named("broken")).toMatchObject({
    label: "BROKEN",
    problem: "The plugin failed to start.",
    definition: { settings: folderSetting },
  });
  // Why: A form that doesn't fit its own defaults is left out, and the plugin still shows.
  expect(named("odd").definition.settings).toBeUndefined();
  const off = shownPlugins(await start({ off: true }), await list());
  expect(new Set(off.plugins.map(({ state }) => state))).toEqual(new Set(["off"]));
});

test("when a new version fails, the version before it runs and stays stored", async () => {
  const { db, start, versions } = await fixture();
  await store(db, tracker("1.0.0"));
  await store(
    db,
    tracker("1.1.0", 'throw new Error("secret detail");'),
    { version: "1.1.0" },
    NOW + 1,
  );
  const installed = await start();
  expect(installed.issueSources[0]!.definition.implementationVersion).toBe("1.0.0");
  expect(await versions()).toHaveLength(2);
  expect(stateOf(installed, NAME, "1.1.0")).toEqual({
    state: "failed",
    problem: "The plugin failed to start.",
  });
  expect(installed.starts.get(NAME)?.map(({ version, problem }) => ({ version, problem }))).toEqual(
    [
      { version: "1.1.0", problem: "The plugin failed to start." },
      { version: "1.0.0", problem: null },
    ],
  );
  expect(pluginRows(installed)).toEqual([
    { name: "plugin:issue-provider:acme-tracker", ok: true, detail: "Version 1.0.0 is running." },
  ]);
});

test("each broken plugin is left out with its reason, and the others start", async () => {
  const { db, start } = await fixture();
  const add = (name: string, code: string, change = {}, stored = code) =>
    store(db, code, { package: name, id: name, ...change }, NOW, stored);
  await add("good", tracker("1.0.0", "", "good"));
  await add("changed", tracker("1.0.0", "", "changed"), {}, "globalThis.ranChanged = true;");
  await add("newer-api", tracker("1.0.0", "", "newer-api"), { apiVersion: 2 });
  await add("other-id", tracker("1.0.0", "", "something-else"));
  await add("slow", "await new Promise(() => {}); export default () => null;");
  await add(
    "agent",
    `export default () => ({
      label: "Agent",
      inference: { usualProvider: "sample", protocols: ["openai-chat"] },
      definition: { kind: "agent-provider", name: "agent", apiVersion: 1,
        implementationVersion: "1.0.0", needs: [] },
    });`,
    { kind: "agent-provider" },
  );
  const installed = await start({ timeoutMs: 1_000 });
  expect(installed.issueSources.map(({ definition }) => definition.name)).toEqual(["good"]);
  expect(installed.agentProviders).toEqual([]);
  const problem = (name: string) => stateOf(installed, name, "1.0.0").problem;
  expect(problem("changed")).toContain("doesn't match the checksum");
  expect(problem("newer-api")).toContain("needs plugin API version 2");
  expect(problem("other-id")).toContain("differ in: ID");
  expect(problem("slow")).toContain("took too long");
  expect(problem("agent")).toBe('Unknown runner integration for "agent".');
  expect(globalThis).not.toHaveProperty("ranChanged");
});

test("an inference provider starts only with every part and an address that is safe for keys", async () => {
  const { db, start } = await fixture();
  const keyText = (url: string) =>
    `key: { label: "Key", description: "Billed per use.", link: { label: "Get one", url: "${url}" } }`;
  const text = keyText("https://acme.test/keys");
  const calls = "async checkKey() {}, async models() {}";
  const add = (id: string, endpoints: string, parts = `${text}, ${calls}`) =>
    store(
      db,
      `export default () => ({
        label: "Acme", endpoints: ${endpoints}, ${parts},
        definition: { kind: "inference-provider", name: "${id}", apiVersion: 1,
          implementationVersion: "1.0.0", needs: [] },
      });`,
      { package: id, id, kind: "inference-provider" },
    );
  const address = (value: string) => JSON.stringify({ "openai-chat": value });
  const https = address("https://models.acme.test/v1");
  await add("good", https);
  await add("no-check", https, `${text}, async models() {}`);
  await add("no-models", https, `${text}, async checkKey() {}`);
  await add("no-text", https, calls);
  await add("plain-link", https, `${keyText("http://acme.test/keys")}, ${calls}`);
  await add("no-address", "{}");
  await add("other-format", '{ grpc: "https://models.acme.test" }');
  const unsafe = {
    plain: "http://models.acme.test/v1",
    user: "https://user@models.acme.test/v1",
    query: "https://models.acme.test/v1?key=1",
    fragment: "https://models.acme.test/v1#",
    slash: "https://models.acme.test/v1/",
    text: "models.acme.test",
  };
  for (const [id, value] of Object.entries(unsafe)) await add(id, address(value));

  const installed = await start();
  expect(installed.inferenceProviders?.map(({ definition }) => definition.name)).toEqual(["good"]);
  const problem = (id: string) => stateOf(installed, id, "1.0.0").problem;
  for (const id of ["no-check", "no-models", "no-text"]) expect(problem(id)).toMatch(/ API key/);
  expect(problem("plain-link")).toContain("The provider's key");
  expect(problem("no-address")).toBe("The provider names no address.");
  expect(problem("other-format")).toBe("The provider names a format that Paws doesn't know: grpc.");
  for (const id of Object.keys(unsafe))
    expect(problem(id)).toBe(
      "The provider's address for openai-chat must start with https:// and have no user name, query, fragment or slash at its end.",
    );
});

test("only our own package may carry Claude's, Codex's or OpenCode's ID, and runners keep their own copy", async () => {
  const { db, start } = await fixture();
  const agent = (id: string, before = "") => `
    ${before}
    import { createFakeAgentProvider } from "${import.meta.resolve("../src/plugins")}";
    export default () => {
      const agent = createFakeAgentProvider("${id}");
      return { ...agent, definition: { ...agent.definition, implementationVersion: "3.0.0" } };
    };`;
  const add = (name: string, id: string, code = agent(id), saved = code) =>
    store(db, code, { package: name, id, kind: "agent-provider", version: "3.0.0" }, NOW, saved);
  const ours = (id: string) => `@pmdroid/paws-plugin-${id}`;
  await add(ours("claude"), "claude");
  await add(ours("codex"), "codex", agent("codex", 'throw new Error("no");'));
  await add(ours("opencode"), "opencode", agent("opencode"), "globalThis.ranChangedAgent = true;");
  await add("@acme/paws-claude", "claude");
  await add(ours("codex-copy"), "codex");
  await add(ours("grok"), "grok");
  await add("@acme/paws-sample", "sample-agent");

  const started = await start();
  const problem = (name: string) => stateOf(started, name, "3.0.0").problem;
  expect(problem(ours("claude"))).toBeNull();
  expect(problem(ours("codex"))).toBe("The plugin failed to start.");
  expect(problem(ours("opencode"))).toContain("doesn't match the checksum");
  expect(globalThis).not.toHaveProperty("ranChangedAgent");
  for (const [name, id] of [
    ["@acme/paws-claude", "claude"],
    [ours("codex-copy"), "codex"],
    [ours("grok"), "grok"],
  ] as const)
    expect(problem(name)).toBe(`The ID "${id}" belongs to one of Paws' own plugins.`);

  const kept = liveAgents(started);
  expect(kept.own.map(({ definition }) => definition.name)).toEqual(["claude"]);
  expect(kept.added.map(({ definition }) => definition.name)).toEqual(["sample-agent"]);
  const details = pluginRows(started).map(({ detail }) => detail);
  expect(details).toContain("Version 3.0.0: The plugin failed to start.");
  expect(details).toContain("Version 3.0.0 is running.");
});

test("only GitHub Issues works through GitHub's connection, and only that way", async () => {
  const { db, start } = await fixture();
  const own = tracker("1.0.0", "", "github-issues");
  const other = tracker("1.0.0").replace("label:", 'codeHost: "github", create() {}, label:');
  const name = "@pmdroid/paws-plugin-github-issues";
  await store(db, own, { package: name, id: "github-issues" });
  await store(db, other, { package: "other" });
  const installed = await start({ githubPeople: true, codeHost: true });
  expect(installed.repositoryTracker).toBeUndefined();
  expect(installed.issueSources).toEqual([]);
  const problem = (plugin: string) => stateOf(installed, plugin, "1.0.0").problem;
  expect(problem(name)).toBe("The plugin doesn't work through GitHub's connection.");
  expect(problem("other")).toBe("Only GitHub Issues can work through GitHub's connection.");
});

test("a check runs from its package, and work that needs one that doesn't run is told why", async () => {
  const { db, start } = await fixture();
  const add = (name: string, code: string, change = {}, at = NOW) =>
    store(db, code, { package: name, id: name, kind: "stage", ...change }, at);
  await add("good", checkPlugin("good", "", ["storeEvidence"]), { needs: ["storeEvidence"] });
  await add("same", checkPlugin("good"), { id: "good" }, NOW - 1);
  await add("work", checkPlugin("work", 'phase: "work",'));
  await add("commands", checkPlugin("commands", "", ["runChecks"]), { needs: ["runChecks"] });
  const installed = await start();
  expect(installed.stages.map(({ plugin }) => plugin.definition.name)).toEqual(["good"]);
  expect(installed.stages[0]?.displayName).toBe("Acme");
  expect(pluginRows(installed).filter(({ ok }) => !ok)).toEqual([
    {
      name: "plugin:stage:commands",
      ok: false,
      detail: "Version 1.0.0: This plugin needs runChecks. Paws can't give a check that yet.",
    },
    {
      name: "plugin:stage:good",
      ok: false,
      detail: "Version 1.0.0: Another installed plugin has the same ID.",
    },
    {
      name: "plugin:stage:work",
      ok: false,
      detail: "Version 1.0.0: Paws only runs plugins that check finished work.",
    },
  ]);

  await add("later", checkPlugin("later"));
  const stored = await db.run(pluginPackagesSteps);
  expect(missingStage(installed, stored, "work")).toBe(
    "which didn't start: Paws only runs plugins that check finished work.",
  );
  expect(missingStage(installed, stored, "later")).toContain("starts in a moment");
  expect(missingStage(installed, stored, "absent")).toContain("isn't installed");
  const off = await start({ off: true });
  expect(off.stages).toEqual([]);
  expect(missingStage(off, stored, "good")).toContain("PAWS_PLUGINS=off");
});

test("an extension runs only as the version installed last, and a check has one name among all kinds", async () => {
  const { db, start } = await fixture();
  const add = (name: string, code: string, change = {}, at = NOW) =>
    store(
      db,
      code,
      { package: name, id: name, kind: "extension", check: { configSchema: true }, ...change },
      at,
    );
  await add("look", extension("look"));
  await add("taken", checkPlugin("look"), { id: "look", kind: "stage", check: undefined }, NOW - 1);
  await add("handler", extension("handler", "onEvent() {},"));
  await add("needy", extension("needy").replace("needs: []", 'needs: ["shell"]'), {
    needs: ["shell"],
  });
  const installed = await start();
  expect(installed.stages.map(({ plugin }) => plugin.definition.name)).toEqual(["look"]);
  expect(pluginRows(installed).filter(({ ok }) => !ok)).toEqual([
    {
      name: "plugin:extension:handler",
      ok: false,
      detail: "Version 1.0.0: The extension can't hold onEvent.",
    },
    {
      name: "plugin:extension:needy",
      ok: false,
      detail:
        "Version 1.0.0: An extension can only need browser, evidence, compare, progress, agentEvidence, data, issues, helper, start, tools.write, each once. This one asks for shell.",
    },
    {
      name: "plugin:stage:look",
      ok: false,
      detail: "Version 1.0.0: Another installed plugin has the same ID.",
    },
  ]);

  await add("look", "throw new Error('No start');", { version: "2.0.0" }, NOW + 2);
  await installed.sync();
  for (const paws of [installed, await start()]) {
    expect(paws.stages.some(({ displayName, build }) => displayName === "Acme" && build)).toBe(
      false,
    );
    expect(stateOf(paws, "look", "2.0.0")).toMatchObject({ state: "failed" });
  }
  const stored = await db.run(pluginPackagesSteps);
  expect(stored.filter((row) => row.package === "look").map((row) => row.version)).toEqual([
    "1.0.0",
    "2.0.0",
  ]);
});

test("with plugins off, nothing is loaded", async () => {
  const { db, start } = await fixture();
  await store(db, tracker("1.0.0", "globalThis.ranWhileOff = true;"));
  const installed = await start({ off: true });
  expect(installed.issueSources).toEqual([]);
  expect(stateOf(installed, NAME, "1.0.0").state).toBe("off");
  expect(globalThis).not.toHaveProperty("ranWhileOff");
});

test("Paws starts with an installed sample tracker, and without it when plugins are off", async () => {
  const fixtures = resolve(import.meta.dir, "fixtures");
  const sample = folder(join(fixtures, "tmp-plugin-"));
  cpSync(join(fixtures, "plugin-package"), sample, { recursive: true });
  expect(
    await runPluginCli(
      ["build", sample],
      () => {},
      () => {},
    ),
  ).toBe(0);
  const code = readFileSync(join(sample, "dist/plugin.js"), "utf8");
  const home = await migratedHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  await withHomeStore(home, (db) =>
    store(db, code, {
      package: "@acme/paws-sample-tracker",
      version: "1.2.0",
      id: "sample-tracker",
      hosts: ["issues.example.test"],
    }),
  );
  const env = localEnv(home);
  const checksOf = async (extra: Record<string, string>) => {
    const paws = await startPaws({ ...env, ...extra });
    try {
      const { request } = await openLocalPaws(paws.server);
      const response = await request("/api/settings/doctor");
      const { checks } = (await response.json()) as { checks: { name: string; detail: string }[] };
      return new Map(checks.map(({ name, detail }) => [name, detail]));
    } finally {
      await paws.stop();
    }
  };
  const running = await checksOf({});
  expect(running.get("plugin:issue-provider:sample-tracker")).toBe("Version 1.2.0 is running.");
  expect(running.has("Installed plugins")).toBe(false);
  expect((await checksOf({ PAWS_PLUGINS: "off" })).get("Installed plugins")).toContain(
    "PAWS_PLUGINS=off keeps these plugins from running: ",
  );
  await expect(startPaws({ ...env, PAWS_PLUGINS: "no" })).rejects.toThrow("PAWS_PLUGINS");
  // Why: Paws starts three times here, which takes over 20 seconds on a busy CI machine.
}, 60_000);

test("Paws starts with an installed agent package", async () => {
  const home = await migratedHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  await withHomeStore(home, (db) => installPackagedPlugin(db, "claude"));
  const paws = await startPaws(localEnv(home));
  try {
    const { request } = await openLocalPaws(paws.server);
    const response = await request("/api/settings/doctor");
    const { checks } = (await response.json()) as {
      checks: { name: string; detail: string; plugin?: { id: string; version: string } }[];
    };
    // Why: The agent's own rows say what Paws holds for it, here no account yet.
    expect(checks.find(({ name }) => name === "claude-accounts")).toMatchObject({
      detail: "no Claude account yet; work that names Claude waits until a member signs in",
      plugin: { id: "agent-provider:claude", version: packagedPluginVersion("claude") },
    });
  } finally {
    await paws.stop();
  }
});

test("saved OpenTelemetry settings take effect in the running Paws", async () => {
  const home = await migratedHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  await withHomeStore(home, (db) => installPackagedPlugin(db, "opentelemetry"));
  const received: string[] = [];
  const collector = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      received.push(new URL(request.url).pathname);
      return new Response(new Uint8Array(), {
        headers: { "content-type": request.headers.get("content-type")! },
      });
    },
  });
  cleanups.push(() => collector.stop(true));
  const paws = await startPaws(localEnv(home));
  try {
    const { request } = await openLocalPaws(paws.server);
    const path = "/api/settings/plugins";
    const id = "exporter:opentelemetry";
    const send = async (method: string, to: string, body: object) => {
      const headers = { "content-type": "application/json" };
      const response = await request(to, { method, headers, body: JSON.stringify(body) });
      expect(response.status).toBe(200);
      return response.json();
    };
    const entry = async () => {
      const { entries } = (await (await request(path)).json()) as {
        entries: { id: string; revision: number; defaults: object; status: { facts: object[] } }[];
      };
      return entries.find((one) => one.id === id)!;
    };
    const { revision, defaults, status } = await entry();
    expect(status.facts).toEqual([]);
    const values = { ...defaults, enabled: true, endpoint: collector.url.origin };
    expect(
      await send("POST", `${path}/actions`, { pluginId: id, action: "test", values }),
    ).toMatchObject({ result: { state: "working" } });
    expect(received).toEqual(["/v1/metrics"]);
    expect((await entry()).status.facts).toEqual([]);
    await send("PUT", path, { id, expectedRevision: revision, values });
    expect((await entry()).status.facts).toMatchObject([
      { name: "Metrics" },
      { name: "Alerts and item updates" },
    ]);
  } finally {
    await paws.stop();
  }
});

test("a plugin that doesn't run keeps its page: its reason, its values and its log", async () => {
  const home = await migratedHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  await withHomeStore(home, (db) =>
    store(db, "throw new Error('broken');", {
      package: "@acme/paws-files",
      kind: "exporter",
      id: "files",
      label: "Files",
      settings: folderSetting,
    }),
  );
  const visit = async (extra: Record<string, string>, next: string) => {
    const paws = await startPaws({ ...localEnv(home), ...extra });
    try {
      const { request } = await openLocalPaws(paws.server);
      const path = "/api/settings/plugins";
      const read = async () => {
        const { entries } = (await (await request(path)).json()) as {
          entries: { id: string; revision: number }[];
        };
        return entries.find(({ id }) => id === "exporter:files")!;
      };
      const entry = await read();
      const saved = await request(path, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: entry.id,
          expectedRevision: entry.revision,
          values: { folder: next },
        }),
      });
      expect(saved.status).toBe(200);
      const { log } = (await (await request(`${path}?log=exporter:files`)).json()) as {
        log: { action: string }[];
      };
      return { entry, after: await read(), changes: log.length };
    } finally {
      await paws.stop();
    }
  };
  const failed = await visit({}, "reports");
  expect(failed.entry).toMatchObject({
    label: "Files",
    package: "@acme/paws-files",
    version: "1.0.0",
    state: "failed",
    reason: "The plugin failed to start.",
    runningVersion: null,
    canEdit: true,
    defaults: { folder: "costs" },
  });
  expect(failed.after).toMatchObject({ workspace: { folder: "reports" } });
  expect(failed.changes).toBe(1);
  const off = await visit({ PAWS_PLUGINS: "off" }, "archive");
  expect(off.entry).toMatchObject({ state: "off", workspace: { folder: "reports" } });
  expect(off.after).toMatchObject({ workspace: { folder: "archive" } });
  expect(off.changes).toBe(2);
});

test("an admin can switch an installed inference provider off and on", async () => {
  const home = await migratedHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  await withHomeStore(home, async (db) => {
    for (const name of ["anthropic", "openai", "openrouter"]) await installPackagedPlugin(db, name);
  });
  const real = globalThis.fetch;
  cleanups.push(() => void (globalThis.fetch = real));
  // Why: Paws reads the providers' model lists when it starts, and a test never leaves this machine.
  globalThis.fetch = (async (input, init) =>
    new URL(input instanceof Request ? input.url : input).hostname === "127.0.0.1"
      ? real(input, init)
      : new Response(null, { status: 503 })) as typeof fetch;
  const paws = await startPaws(localEnv(home));
  try {
    const { request } = await openLocalPaws(paws.server);
    const switches = async () => {
      const response = await request("/api/settings/plugins");
      return ((await response.json()) as { switches: { revision: number; entries: object[] } })
        .switches;
    };
    const provider = (name: string, label: string, enabled = true) => ({
      id: `inference-provider:${name}`,
      label,
      enabled,
    });
    const { revision, entries } = await switches();
    expect(entries).toEqual(
      expect.arrayContaining([
        provider("anthropic", "Anthropic"),
        provider("openai", "OpenAI"),
        provider("openrouter", "OpenRouter"),
      ]),
    );
    const save = await request("/api/settings/plugins", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "inference-provider:openrouter",
        enabled: false,
        expectedRevision: revision,
      }),
    });
    expect(save.status).toBe(200);
    const after = (await switches()).entries;
    expect(after).toContainEqual(provider("openrouter", "OpenRouter", false));
    expect(after).toContainEqual(provider("openai", "OpenAI"));
  } finally {
    await paws.stop();
  }
});

test("a new Paws asks for a coding agent, then for a restart, and then it's ready", async () => {
  const { start } = await fixture();
  const empty = await start();
  const row = {
    manifest: { kind: "agent-provider" as const, package: NAME, version: "1.0.0", sha256: "a" },
  };
  const setup = (installed: typeof empty, stored: (typeof row)[]) =>
    pluginSetup(installed, stored, "agent-provider");
  expect(setup(empty, [])).toBe("missing");
  expect(setup(empty, [row])).toBe("restart");
  expect(pluginSetup(empty, [row], "vm-provider")).toBe("missing");
  const failed = new Map([
    [
      NAME,
      [
        {
          version: "1.0.0",
          sha256: "a",
          problem: "broken",
          kind: "agent-provider",
          pluginId: NAME,
          label: NAME,
        },
      ],
    ],
  ]);
  expect(setup({ ...empty, starts: failed }, [row])).toBe("missing");
  const running = { ...empty, agentProviders: [{} as (typeof empty.agentProviders)[number]] };
  expect(setup(running, [row])).toBe("ready");
});

test("an upgrade lacking a promised VM operation leaves the working version in place", async () => {
  const { db, start, versions } = await fixture();
  for (const [offset, version] of ["1.0.0", "2.0.0"].entries()) {
    const code = `export default () => ({
      definition:{kind:"vm-provider",name:"acme-cloud",apiVersion:1,implementationVersion:"${version}",needs:[],
        settings:{schemaVersion:1,scope:"workspace",schema:{type:"object"},secrets:[{id:"token",credentialKind:"api-token",label:"Acme"}]}},
      capabilities:{sleep:true,exec:false,snapshot:false},
      adapter:{create(){},status(){},delete(){},verifyNetwork(){},sleep(){},${offset === 0 ? "wake(){}" : ""}},
      runnerBootstrap:null,catalogue:{pricesCheckedOn:null,billedWhile:"awake",sizes:()=>[],smallest:()=>null,price:()=>null}
    });`;
    await store(db, code, { kind: "vm-provider", id: "acme-cloud", version }, NOW + offset);
  }
  const installed = await start();
  expect(stateOf(installed, NAME, "2.0.0")).toMatchObject({
    state: "failed",
    problem: expect.stringContaining("lacks wake()"),
  });
  expect(installed.vmProviders.map((p) => p.definition.implementationVersion)).toEqual(["1.0.0"]);
  expect(await versions()).toEqual([`${NAME}@1.0.0`, `${NAME}@2.0.0`]);
});

test("a connected app starts under its installed identity and requires a handler", async () => {
  const { db, start } = await fixture();
  const code = connectedApp(tracker("1.0.0")).replace("provider()", "handle()");
  await store(db, code, { kind: "connected-app" });
  const started = await start();
  expect(started.connectedApps?.[0]?.id).toBe("acme-tracker");
  expect(await started.connectedApps?.[0]?.current()).toBe(true);
  expect((await start({ off: true })).connectedApps).toEqual([]);
  const bad = connectedApp(tracker("1.0.0", "", "other"));
  await store(db, bad, { package: "other", kind: "connected-app", id: "other" });
  const checked = await start();
  expect(checked.connectedApps).toHaveLength(1);
  expect(stateOf(checked, "other", "1.0.0").problem).toContain("handle");
});

test("a connected app declares its own route and static setup instructions", async () => {
  const { db, start } = await fixture();
  const code = (id: string, route: string, help: string) =>
    connectedApp(tracker("1.0.0", "", id)).replace(
      "provider()",
      `setup: ${JSON.stringify({ route, configurationHelp: help })}, handle()`,
    );
  const prefix = "/api/integrations/";
  for (const [id, route, help] of [
    ["sample", "sample", "Configure the workspace."],
    ["other", "hoot", "Reserved route"],
    ["broken", "broken", "<invalid>"],
  ] as const) {
    await store(db, code(id, prefix + route + "/v1", help), {
      package: "@acme/" + id,
      kind: "connected-app",
      id,
    });
  }
  const apps = await start();
  expect(apps.connectedApps?.map(({ id }) => id)).toEqual(["sample"]);
  for (const id of ["other", "broken"]) {
    expect(stateOf(apps, "@acme/" + id, "1.0.0").problem).toContain("Invalid connected app setup");
  }
});

test("Hoot installs, leaves and returns live while another connected app stays put", async () => {
  const { db, start } = await fixture();
  const sample = connectedApp(tracker("1.0.0")).replace("provider()", "handle()");
  await store(db, sample, { kind: "connected-app" });
  const running = await start();
  const other = running.connectedApps![0]!;
  const name = "@pmdroid/paws-plugin-hoot";
  await installPackagedPlugin(db, "hoot");
  expect(await running.sync()).toBe(true);
  const app = running.connectedApps?.find((entry) => entry.id === "hoot");
  expect(app?.app.setup?.route).toBe("/api/integrations/hoot/v1");
  expect(app?.app.setup?.webhook?.issued).toContain("Hoot");
  expect(await app?.current()).toBe(true);
  await db.run((q) => deletePluginPackageSteps(q, name));
  expect(await app?.current()).toBe(false);
  expect(await running.sync()).toBe(true);
  expect(running.connectedApps).toEqual([other]);
  await installPackagedPlugin(db, "hoot");
  await running.sync();
  expect(running.connectedApps?.find((entry) => entry.id === "hoot")).not.toBe(app);
  expect(running.connectedApps?.find((entry) => entry.id === other.id)).toBe(other);
  expect(await other.current()).toBe(true);
  expect(await app?.current()).toBe(false);
});

test("a VM plugin without a network check doesn't load", async () => {
  const { db, start } = await fixture();
  const code = `
    import { fakeVmProvider } from "${import.meta.resolve("./fake-vm-provider")}";
    import { boatCatalogue } from "${import.meta.resolve("../packages/plugin-boat/src/catalogue")}";
    export default () => {
      const { plugin } = fakeVmProvider();
      return { ...plugin, catalogue: boatCatalogue, adapter: { ...plugin.adapter, verifyNetwork: undefined } };
    };`;
  await store(db, code, { kind: "vm-provider", id: "fake" });
  const installed = await start();
  expect(stateOf(installed, NAME, "1.0.0")).toMatchObject({
    state: "failed",
    problem: expect.stringContaining("lacks verifyNetwork()"),
  });
  expect(installed.vmProviders).toEqual([]);
});

test("installed VM cards explain unsupported billing", async () => {
  const home = await migratedHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  await withHomeStore(home, async (db) => {
    for (const id of ["safe", "metered"]) {
      const code = `
        import { fakeVmProvider } from "${import.meta.resolve("./fake-vm-provider")}";
        import { boatCatalogue } from "${import.meta.resolve("../packages/plugin-boat/src/catalogue")}";
        export default () => {
          const { plugin } = fakeVmProvider();
          return { ...plugin, catalogue: { ...boatCatalogue, billedWhile: "${id === "metered" ? "exists" : "awake"}" },
            definition: { ...plugin.definition, name: "${id}",
              settings: { ...plugin.definition.settings,
                secrets: [{ id: "token", credentialKind: "api-token", label: "${id} key", help: "From its site." }] } },
          };
        };`;
      await store(db, code, { package: "@acme/paws-" + id, kind: "vm-provider", id });
    }
  });
  const paws = await startPaws(localEnv(home));
  try {
    const { request } = await openLocalPaws(paws.server);
    const response = await request("/api/settings/vm-providers");
    expect(await response.json()).toMatchObject({
      plugins: expect.arrayContaining([
        expect.objectContaining({
          id: "safe",
          canPlace: true,
        }),
        expect.objectContaining({
          id: "metered",
          canPlace: false,
          note: expect.stringContaining("billing"),
        }),
      ]),
    });
  } finally {
    await paws.stop();
  }
});

test("a network can supply a check alone and sees the current settings for its own ID", async () => {
  const { db, start } = await fixture();
  await store(
    db,
    `export default ({network})=>({
definition:{kind:"network",name:"sample",apiVersion:1,implementationVersion:"1.0.0",needs:[]},
async check(){return {state:"working",facts:[],message:(await network.settings()).name}}
})`,
    { kind: "network", id: "sample" },
  );
  let label = "alpha";
  const { networks } = await start({
    networkHost: (id) => ({
      readSecret: async () => null,
      settings: async () => ({ name: id + " " + label }),
    }),
  });
  const plugin = networks?.[0];
  expect(plugin?.join).toBeUndefined();
  const signal = new AbortController().signal;
  expect((await plugin?.check?.(signal))?.message).toBe("sample alpha");
  label = "beta";
  expect((await plugin?.check?.(signal))?.message).toBe("sample beta");
});

test("a network with an incomplete join cannot start", async () => {
  const { db, start } = await fixture();
  await store(
    db,
    `export default ()=>({
definition:{kind:"network",name:"sample",apiVersion:1,implementationVersion:"1.0.0",needs:[]},join:{}
})`,
    { kind: "network", id: "sample" },
  );
  const installed = await start();
  expect(installed.networks).toEqual([]);
  expect(installed.starts.get(NAME)?.[0]?.problem).toContain("join.credential");
});
