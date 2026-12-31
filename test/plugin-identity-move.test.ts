import { bindingName } from "../src/plugin-settings";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createFakeNpmRegistry, createPluginPackages, runPluginCli } from "../src/plugin-packages";
import { openSecret, sealSecret } from "../src/credentials";
import {
  readSecretSteps,
  replaceSecretSteps,
  savePluginScopedValueSteps,
  updateSettingSteps,
  type Db,
} from "../src/db";
import { storePlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const TRACKER = "@acme/paws-tracker";
const OTHER = "issue-provider:acme-tracker";
const moved = (id: string, kind = "stage") => ({
  ...{ id, name: `@pmdroid/paws-plugin-${id}` },
  ...{ from: `${kind}:${id}`, to: `extension:${id}` },
});
const ACCESSIBILITY = moved("accessibility");
const MCP = moved("mcp", "agent-tool");
const MOVED = [
  ACCESSIBILITY,
  ...["screenshots", "page-speed", "security-scan"].map((id) => moved(id)),
  ...["ci-main", "sentry"].map((id) => moved(id, "event-source")),
  MCP,
];
const { name: NAME, from: OLD, to: NEW } = ACCESSIBILITY;
const PARTS: Record<string, string> = {
  stage: `phase: "verify", async run() {},`,
  extension: `check: { async run() { return { kind: "pass", evidence: [] }; } },`,
  "issue-provider": `label: "Acme", start() {}, callback() {}, disconnect() {}, provider() {},`,
};

async function pack(id: string, version: string, name: string = NAME, settings?: object) {
  const folder = mkdtempSync(join(tmpdir(), "paws-identity-move-"));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, "src"));
  const [kind, plugin] = id.split(":") as [string, string];
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({ name, version, paws: { label: "Shown", entry: "src/index.js" } }),
  );
  writeFileSync(
    join(folder, "src/index.js"),
    `export default () => ({
      ${settings ? `on: { "branch.checked": async () => {} },` : PARTS[kind]}
      definition: {
        kind: "${kind}", name: "${plugin}", apiVersion: 1, implementationVersion: "${version}",
        needs: [], ${kind === "issue-provider" || settings ? "" : "configSchema: true,"}
        ${settings ? `settings: ${JSON.stringify(settings)},` : ""}
      },
    });`,
  );
  const errors: string[] = [];
  const code = await runPluginCli(
    ["pack", folder],
    () => {},
    (text) => errors.push(text),
  );
  return { code, errors, dist: join(folder, "dist") };
}

async function packed(...plugin: Parameters<typeof pack>) {
  const { dist, ...result } = await pack(...plugin);
  expect(result).toEqual({ code: 0, errors: [] });
  const path = join(
    dist,
    readdirSync(dist).find((file) => file.endsWith(".tgz"))!,
  );
  const manifest = await Bun.file(join(dist, "paws-plugin.json")).json();
  return { path, manifest, bytes: readFileSync(path) };
}

async function install(db: Db, path: string, secretsDir = "/unused") {
  const out: string[] = [];
  const say = (text: string) => void out.push(text);
  const code = await runPluginCli(["install", path], say, say, async () => ({
    ...{ store: db, secretsDir },
    close: async () => {},
  }));
  return { code, text: out.join("\n") };
}

/* Why: Whole rows, so a change to any column of any plugin shows. */
const saved = (db: Db) =>
  db.run(function* (q) {
    const sorted = (rows: object[]) => rows.map((row) => JSON.stringify(row)).sort();
    return {
      packages: sorted(yield* q.all(q.orm.select().from(q.t.pluginPackage))),
      settings: sorted(yield* q.all(q.orm.select().from(q.t.setting))),
      scoped: sorted(yield* q.all(q.orm.select().from(q.t.pluginScopedValue))),
      audit: sorted(yield* q.all(q.orm.select().from(q.t.workspaceAccessAudit))),
    };
  });

async function fixture({ name, from, to } = ACCESSIBILITY, settings?: object) {
  const { db, close } = await tempStore();
  cleanups.push(() => close());
  const { workspace, userId } = await workspaceWithRunners(db);
  const second = "second-workspace";
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({
      ...{ id: second, organizationId: "org-2", name: "Second" },
      ...{ createdAt: NOW, updatedAt: NOW },
    }),
  );
  const next = await packed(to, "0.2.0", name, settings);
  // Why: This Paws no longer packs or installs the old kind, so the row stands in for what an older one saved.
  const old = {
    ...next.manifest,
    kind: from.split(":")[0]!,
    version: "0.1.0",
    sha256: "0".repeat(64),
  };
  await storePlugin(db, old, new Uint8Array([1]));
  expect(await install(db, (await packed(OTHER, "1.0.0", TRACKER)).path)).toMatchObject({
    code: 0,
  });
  const put = (key: string, value: object) =>
    db.run((q) => updateSettingSteps(q, key, () => JSON.stringify(value), NOW));
  const scoped = (pluginId: string, scope: "member" | "repository", id: string) =>
    db.run((q) =>
      savePluginScopedValueSteps(q, {
        ...{ workspaceId: workspace.id, pluginId, scope, id },
        ...{ expectedRevision: 0, values: { level: pluginId.length } },
      }),
    );
  for (const [i, id] of [from, `${from}-old`, OTHER].entries()) {
    const row = { revision: i + 3, schemaVersion: 1, values: { level: `from ${i}` } };
    await put(`plugin-settings.v1:installation:${id}`, row);
    await put(`plugin-settings.v1:workspace:${workspace.id}:${id}`, row);
    await put(`plugin-settings.v1:workspace:${second}:${id}`, { ...row, revision: 9 });
    expect(await scoped(id, "member", userId)).toBe(1);
    expect(await scoped(id, "repository", "acme/shop")).toBe(1);
  }
  for (const id of [from, `${from}-old`]) {
    await put(`event-source.v1:${workspace.id}:${id}:failure`, { itemId: "one" });
    await put(`agent-tool-state.v1:${workspace.id}:${id}:docs`, { tools: [] });
    await put(`event-cursor.v1:${workspace.id}:${id}`, { cursor: "4" });
    await put(`event-details.v1:item-${id}`, { source: id, fingerprint: "failure" });
  }
  await put(`workspace-plugins-off:${workspace.id}`, { revision: 4, off: [OTHER, from] });
  await put(`workspace-plugins-off:${second}`, { revision: 7, off: [OTHER] });
  const packages = createPluginPackages({
    store: db,
    registry: createFakeNpmRegistry().registry,
    now: () => NOW,
  });
  return { db, workspaceId: workspace.id, second, userId, old, next, put, packages };
}

test.each(MOVED)(
  "installing the new kind of $id moves every saved row once and leaves other plugins alone",
  async (move) => {
    const { id, name, from, to } = move;
    const { db, workspaceId, second, old, next } = await fixture(move);
    const before = await saved(db);
    expect(await install(db, next.path)).toEqual({
      code: 0,
      text: `Installed Shown (${id}) 0.2.0.\nStart or restart Paws to run it.`,
    });
    const after = await saved(db);

    const own = (row: string) => row.includes(name);
    expect(after.packages.filter(own).map((row) => JSON.parse(row))).toMatchObject([
      { version: "0.2.0", kind: "extension", pluginId: id },
    ]);
    expect(after.packages.filter((row) => !own(row))).toEqual(
      before.packages.filter((row) => !own(row)),
    );
    // Why: Apart from the ID, only the switches change: their revision and the time they were saved.
    const renamed = (row: string) => row.replace(new RegExp(`${from}(?!-)`), to);
    const polled = (row: string) => new RegExp(`event-cursor.v1:.*${from}"`).test(row);
    expect(after.settings.some(polled)).toBe(false);
    const report = (row: string) => row.includes(`"event-details.v1:item-${from}"`);
    expect(JSON.parse(JSON.parse(after.settings.find(report)!).value)).toEqual({
      ...{ source: to, fingerprint: "failure" },
    });
    const switches = (row: string) => row.includes(`workspace-plugins-off:${workspaceId}`);
    const kept = (row: string) => !switches(row) && !report(row);
    expect(after.settings.filter(kept)).toEqual(
      before.settings
        .filter((row) => kept(row) && !polled(row))
        .map(renamed)
        .sort(),
    );
    expect(after.scoped).toEqual(before.scoped.map(renamed).sort());
    expect(JSON.parse(JSON.parse(after.settings.find(switches)!).value)).toEqual({
      revision: 5,
      off: [to, OTHER],
      changes: [],
    });
    expect(after.settings.join()).toContain(second);

    const added = after.audit.filter((row) => !before.audit.includes(row));
    expect(added.map((row) => JSON.parse(row).subject)).toEqual([
      `${name}@0.2.0 from a file on the command line, SHA-256 ${next.manifest.sha256}, in place of ${from} 0.1.0, SHA-256 ${old.sha256}`,
    ]);

    expect(await install(db, next.path)).toMatchObject({ code: 0 });
    expect(await saved(db)).toEqual(after);
    // Why: The way back is the backup, so the old kind is gone, also for our own package.
    expect(await pack(from, "0.3.0", name)).toMatchObject({
      code: 1,
      ...(from.startsWith("stage:") && {
        errors: [expect.stringContaining("A check is part of a general plugin.")],
      }),
    });
  },
);

test.each(MOVED)(
  "a move of $id that is cut off after its last write leaves everything as it was",
  async (move) => {
    const { db, next } = await fixture(move);
    const before = await saved(db);
    let written = false;
    const cut = Object.assign(Object.create(db) as Db, {
      transaction: (steps: Parameters<Db["transaction"]>[0]) =>
        db.transaction(function* (q) {
          yield* steps(q);
          written = (yield* q.all(q.orm.select().from(q.t.pluginPackage))).some(
            ({ kind }) => kind === "extension",
          );
          throw new Error("cut off");
        }),
    });
    await expect(install(cut, next.path)).rejects.toThrow("cut off");
    expect(written).toBe(true);
    expect(await saved(db)).toEqual(before);
    expect(await install(db, next.path)).toMatchObject({ code: 0 });
    expect((await saved(db)).packages.filter((row) => row.includes(move.name))).toHaveLength(1);
  },
);

test("a new ID that is taken, or a row that Paws can't move, changes nothing", async () => {
  const { db, workspaceId, next, put } = await fixture();
  const refused = async (reason: string) => {
    const before = await saved(db);
    const tried = await install(db, next.path);
    expect(tried.code).toBe(1);
    expect(tried.text).toContain(reason);
    expect(await saved(db)).toEqual(before);
  };
  const drop = (key: string) =>
    db.run((q) => q.exec(q.orm.delete(q.t.setting).where(eq(q.t.setting.key, key))));

  const settings = `plugin-settings.v1:workspace:${workspaceId}:${NEW}`;
  await put(settings, { revision: 1, schemaVersion: 1, values: {} });
  await refused(`Paws already has saved data for "${NEW}" in "${settings}"`);
  await drop(settings);

  const beat = (heartbeatAt: number) =>
    db.run((q) =>
      q.exec(
        q.orm
          .insert(q.t.instance)
          .values({ id: "paws-1", host: "host", role: "all", startedAt: NOW, heartbeatAt })
          .onConflictDoUpdate({ target: q.t.instance.id, set: { heartbeatAt } }),
      ),
    );
  await beat(Date.now());
  await refused("Paws is still running, so the old version stays installed.");
  await beat(0);

  await put(`some-row:${OLD}`, {});
  await refused(`Paws doesn't know how to move the saved data in "some-row:${OLD}"`);
  await drop(`some-row:${OLD}`);

  const other = { workspaceId, pluginId: NEW, scope: "repository", id: "acme/other" } as const;
  await db.run((q) => savePluginScopedValueSteps(q, { ...other, expectedRevision: 0, values: {} }));
  await refused(`Paws already has saved data for "${NEW}", so the old version stays installed.`);
  await db.run((q) =>
    q.exec(q.orm.delete(q.t.pluginScopedValue).where(eq(q.t.pluginScopedValue.pluginId, NEW))),
  );

  await storePlugin(db, { ...next.manifest, package: "@acme/taken" }, new Uint8Array([1]));
  await refused(`The package @acme/taken already provides "accessibility".`);
});

test("only the command line moves a plugin, and only one that is on the list", async () => {
  const { db, workspaceId, second, userId, next, packages } = await fixture();
  // Why: An admin may only install in a Paws with one workspace.
  await db.run((q) => q.exec(q.orm.delete(q.t.workspace).where(eq(q.t.workspace.id, second))));
  const before = await saved(db);
  await expect(packages.installFile({ workspaceId, userId }, next.bytes)).rejects.toThrow(
    `Shown 0.2.0 is a new kind of plugin, so Paws can't install it while it runs. Back up the database, stop Paws and run "paws plugin install <file>"`,
  );
  const unlisted = await packed("extension:acme-tracker", "2.0.0", TRACKER);
  const tried = await install(db, unlisted.path);
  expect(tried).toMatchObject({ code: 1 });
  expect(tried.text).toContain("Every version must provide the same plugin ID and kind.");
  await expect(packages.installFile({ workspaceId, userId }, unlisted.bytes)).rejects.toThrow(
    "Every version must provide the same plugin ID and kind.",
  );
  expect(await saved(db)).toEqual(before);
});

test("saved keys open under the new ID, and a Paws that can't read them changes nothing", async () => {
  const text = { type: "string" };
  const entry = { type: "object", properties: { id: text }, required: ["id"] };
  const { db, workspaceId, second, put, next } = await fixture(MCP, {
    ...{ schemaVersion: 1, scope: "workspace" },
    schema: { type: "object", properties: { servers: { type: "array", items: entry } } },
    secrets: [
      { id: "server", label: "key", credentialKind: "server-key", per: "servers" },
      { id: "account", label: "Account", credentialKind: "account-key" },
    ],
  });
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), "paws-identity-keys-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const dir = folder();
  const name = (workspace: string, id: string, slot: string) =>
    bindingName(workspace, id, slot, slot === "account" ? "account-key" : "server-key");
  const places = [
    [workspaceId, "server-docs"],
    [workspaceId, "account"],
    [second, "server-wiki"],
  ] as const;
  for (const [workspace, slot] of places) {
    const servers = slot === "account" ? "docs" : slot.slice("server-".length);
    await put(`plugin-settings.v1:workspace:${workspace}:${MCP.from}`, {
      ...{ revision: 1, schemaVersion: 1, values: { servers: [{ id: servers }] } },
    });
    const old = name(workspace, MCP.from, slot);
    await db.run((q) => replaceSecretSteps(q, old, sealSecret(dir, old, `${slot} key`), 0));
  }
  const keys = (id: string) =>
    Promise.all(
      places.map(async ([workspace, slot]) => {
        const at = name(workspace, id, slot);
        const row = await db.run((q) => readSecretSteps(q, at));
        return row?.value ? openSecret(dir, at, row.value) : null;
      }),
    );
  const all = ["server-docs key", "account key", "server-wiki key"];

  const before = await saved(db);
  expect(await install(db, next.path, folder())).toMatchObject({
    code: 1,
    text: expect.stringContaining("Paws can't read the plugin's saved keys"),
  });
  expect(await saved(db)).toEqual(before);
  expect(await keys(MCP.from)).toEqual(all);

  expect(await install(db, next.path, dir)).toMatchObject({ code: 0 });
  expect(await keys(MCP.to)).toEqual(all);
  expect(await keys(MCP.from)).toEqual([null, null, null]);
});
