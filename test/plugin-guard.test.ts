import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db, pgSchema } from "../src/db";
import {
  beginPluginGuard,
  createPluginGuard,
  stuckStopChecks,
  stuckStopsSteps,
  turnedOffPluginsSteps,
  type PluginGuard,
} from "../src/plugin-guard";
import { debugged, patience } from "../src/plugin-guard/guard";
import type { StuckReport } from "../src/plugin-guard/thread";
import { watchCalls } from "../src/plugin-guard/watch";
import {
  createFakeNpmRegistry,
  createPluginPackages,
  pluginState,
  startInstalledPlugins,
} from "../src/plugin-packages";
import { storePlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { workspaceWithRunners } from "./runner-slot-fixture";

const NOW = Date.UTC(2026, 11, 31, 8, 30);
const HOUR = 60 * 60_000;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

/* Why: Keeps what the guard would learn, in order. */
function marks() {
  const names = [""];
  const said: string[] = [];
  let inside = 0;
  const unfinished = { count: 0 };
  return {
    ...{ names, said, unfinished },
    now: () => names[inside]!,
    marks: {
      register: (name: string) => names.push(name) - 1,
      enter(call: number) {
        if (inside) return null;
        inside = call;
        said.push(names[call]!);
        return 0;
      },
      leave: (before: number | null) => void (before !== null && (inside = before)),
      began: () => void unfinished.count++,
      ended: () => void unfinished.count--,
    },
  };
}

test("each function of a plugin says when it runs, also in objects inside and in what a call returns", async () => {
  const seen = marks();
  const running: string[] = [];
  const note = () => () => void running.push(seen.now());
  const plugin = Object.freeze({
    definition: { name: "a" },
    webhook: note(),
    on: Object.freeze({
      "review.completed": async () => (note()(), Bun.file(import.meta.path).exists()),
    }),
    tools: [{ name: "find", run: note() }],
    open: () => ({ session: { send: note() } }),
    fail: async () => {
      throw new Error("no");
    },
  });
  const watched = watchCalls(plugin, seen.marks);
  watched.webhook();
  const work = watched.on["review.completed"]();
  expect([seen.now(), seen.unfinished.count]).toEqual(["", 1]);
  await work;
  watched.tools[0]!.run();
  watched.open().session.send();
  await expect(watched.fail()).rejects.toThrow("no");
  expect(running).toEqual(["webhook", "on.review.completed", "tools.run", "open"]);
  expect([seen.now(), seen.unfinished.count]).toEqual(["", 0]);
  expect(watched.definition).toBe(plugin.definition);
});

test("a plugin's class keeps its own fields, its getters and the same object", () => {
  class Provider {
    #used = 0;
    read = 0;
    get label() {
      this.read++;
      return "Acme";
    }
    use() {
      return this.again();
    }
    again() {
      return ++this.#used;
    }
  }
  const seen = marks();
  const provider = new Provider();
  const watched = watchCalls(provider, seen.marks);
  expect(watched).toBe(provider);
  expect(watched.read).toBe(0);
  expect([watched.use(), watched.use(), watched.label]).toEqual([1, 2, "Acme"]);
  // Invariant: A call from inside the plugin is no new sign of life.
  expect(seen.said).toEqual(["use", "use"]);
  expect(() => {
    const broken = watchCalls({ run: () => JSON.parse("{") as unknown }, seen.marks);
    broken.run();
  }).toThrow();
  expect(seen.now()).toBe("");
});

test("Paws waits longer each time that a restart didn't help, and never watches a debugged program", () => {
  expect([0, 1, 2, 3, 4, 20].map((stops) => patience(30, stops))).toEqual([
    30, 30, 30, 60, 120, 3600,
  ]);
  const env = {};
  expect(debugged({ execArgv: [], env })).toBe(false);
  expect(debugged({ execArgv: ["--inspect-brk"], env })).toBe(true);
  expect(debugged({ execArgv: [], env: { BUN_INSPECT: "ws://localhost:1/x" } })).toBe(true);
  expect(debugged({ execArgv: [], env: { BUN_OPTIONS: "--smol --inspect" } })).toBe(true);
});

test("the report of the last stop is read once and not handed on", () => {
  process.env.PAWS_STUCK = "{}";
  expect(createPluginGuard({ command: null }).report).toBe("{}");
  expect(process.env.PAWS_STUCK).toBeUndefined();
  expect(createPluginGuard({ command: null }).report).toBeNull();
});

type Part = { package: string; sha256: string };
const codeOf = (name: string, version: string, kind: string) =>
  new TextEncoder().encode(`export default () => ({ definition: {
    kind: "${kind}", name: "${name}", apiVersion: 1, implementationVersion: "${version}", needs: [],
  }, on: { "review.completed": async () => {} } });`);
const part = (name: string, version = "1.0.0", kind = "extension"): Part => ({
  package: `@acme/${name}`,
  sha256: createHash("sha256")
    .update(codeOf(name, version, kind))
    .digest("hex"),
});
const stop = (change: Partial<StuckReport> = {}): StuckReport => ({
  ...{ at: NOW, seconds: 30, plugin: null, call: null, working: [], ...change },
});

async function site() {
  const { db, close } = await tempStore();
  const folder = mkdtempSync(join(tmpdir(), "paws-guard-"));
  cleanups.push(close, () => rmSync(folder, { recursive: true, force: true }));
  const add = async (
    name: string,
    version = "1.0.0",
    kind: pgSchema.PluginPackageKind = "extension",
    at = 1,
  ) => {
    const code = codeOf(name, version, kind);
    const manifest = {
      ...{
        format: 1,
        ...part(name, version, kind),
        version,
        id: name,
        kind,
        label: name.toUpperCase(),
      },
      ...{ apiVersion: 1, needs: [], entry: "plugin.js" },
      ...(kind === "extension" ? { events: ["review.completed"] } : {}),
    };
    await storePlugin(db, manifest, code, at);
  };
  const begin = async (report: StuckReport | null, now = NOW) => {
    let stops = -1;
    await beginPluginGuard(
      db,
      guardWith(report && JSON.stringify(report), (n) => (stops = n)),
      now,
    );
    return stops;
  };
  const off = async (store: Db = db) => [...(await store.run(turnedOffPluginsSteps)).keys()];
  const start = () => startInstalledPlugins({ store: db, folder, off: false });
  return { db, add, begin, off, start };
}
const guardWith = (report: string | null, start: PluginGuard["start"]): PluginGuard => ({
  ...{ report, start, ending: () => undefined, starting: () => () => undefined },
  watch: (plugin) => plugin,
});

test("the plugin that Paws stood still in is turned off, and only that build of it", async () => {
  const { add, begin, off, start, db } = await site();
  await add("a");
  await add("b");
  expect(await begin(null)).toBe(0);
  expect(await off()).toEqual([]);
  const found = stop({ plugin: part("a"), call: "on.review.completed", working: [part("b")] });
  expect(await begin(found)).toBe(0);
  expect(await off()).toEqual(["@acme/a"]);
  const installed = await start();
  const about = (name: string, version = "1.0.0") =>
    pluginState(installed, `@acme/${name}`, version, part(name, version).sha256);
  expect(about("a")).toEqual({
    state: "turned_off",
    problem: `Paws turned this version off on 2026-12-31 at 08:30 UTC, because it kept Paws from working for 30 seconds in "on.review.completed". Install a fixed version, or turn this one on again.`,
  });
  expect(about("b")).toEqual({ state: "running", problem: null });
  expect(await db.run((q) => stuckStopsSteps(q, NOW))).toEqual([]);

  await add("a", "1.0.1", "extension", 2);
  await installed.sync();
  expect(about("a", "1.0.1").state).toBe("running");
});

test("without a clear cause a plugin is turned off only after three stops in a day with it alone", async () => {
  const { add, begin, off, db } = await site();
  for (const name of ["a", "b", "c"]) await add(name);
  expect(await begin(stop({ at: NOW - 30 * HOUR, working: [part("a")] }), NOW - 30 * HOUR)).toBe(1);
  expect(await begin(stop({ working: [part("a"), part("b")] }))).toBe(1);
  expect(await begin(stop({ working: [part("a"), part("b"), part("c")] }))).toBe(2);
  // Why: Both were there each time, so nobody can tell.
  expect(await begin(stop({ working: [part("a"), part("b")] }))).toBe(3);
  expect(await begin(stop())).toBe(4);
  expect(await begin(stop({ working: [part("a")] }))).toBe(5);
  expect(await off()).toEqual([]);
  expect(await begin(stop({ working: [part("a"), part("b")] }))).toBe(6);
  expect(await off()).toEqual([]);
  expect(await begin(stop({ working: [part("a"), part("c")] }))).toBe(0);
  expect(await off()).toEqual(["@acme/a"]);
  expect(await db.run((q) => stuckStopsSteps(q, NOW + 1))).toEqual([]);
});

test("the code host stays on, and Doctor says what happened", async () => {
  const { add, begin, off, db } = await site();
  await add("host", "1.0.0", "code-host");
  expect(await begin(stop({ plugin: part("host", "1.0.0", "code-host"), call: "webhook" }))).toBe(
    1,
  );
  expect(await off()).toEqual([]);
  const checks = async (now = NOW) =>
    stuckStopChecks(await db.run((q) => stuckStopsSteps(q, now)), () => "Acme");
  const [check] = await checks();
  expect(check).toMatchObject({ name: "Paws got stuck", ok: false });
  expect(check!.detail).toContain('in the plugin Acme ("webhook"), which Paws never turns off');
  expect(await checks(NOW + 25 * HOUR)).toEqual([]);
  // Why: The build may be gone by the time that Paws reads the report.
  expect(await begin(stop({ plugin: part("gone") }))).toBe(2);
  expect(await off()).toEqual([]);
});

test("a report or a record that nobody can read doesn't keep Paws from starting", async () => {
  const { db } = await site();
  let stops = -1;
  await beginPluginGuard(
    db,
    guardWith("not json", (count) => (stops = count)),
    NOW,
  );
  expect(stops).toBe(0);
});

test("turning it off and on again reaches every running Paws, and only an admin can", async () => {
  const { db, add, begin, off, start } = await site();
  const { workspace, userId } = await workspaceWithRunners(db);
  const actor = { workspaceId: workspace.id, userId };
  await add("a");
  const other = await start();
  const state = () => pluginState(other, "@acme/a", "1.0.0", part("a").sha256).state;
  expect(state()).toBe("running");
  await begin(stop({ plugin: part("a"), call: "run" }));
  expect(await other.sync()).toBe(true);
  expect(state()).toBe("turned_off");
  expect(await other.sync()).toBe(false);

  const packages = createPluginPackages({
    ...{ store: db, registry: createFakeNpmRegistry().registry },
  });
  const stranger = { ...actor, userId: "nobody" };
  await expect(packages.turnOnAgain(stranger, "@acme/a")).rejects.toThrow();
  expect(state()).toBe("turned_off");
  expect(await packages.turnOnAgain(actor, "@acme/a")).toBe(true);
  expect(await packages.turnOnAgain(actor, "@acme/a")).toBe(false);
  expect(await other.sync()).toBe(true);
  expect(state()).toBe("running");
  const audit = await db.run((q) =>
    q.all(q.orm.select({ action: q.t.workspaceAccessAudit.action }).from(q.t.workspaceAccessAudit)),
  );
  expect(audit.filter(({ action }) => action === "plugin.turned_on")).toHaveLength(1);

  await begin(stop({ plugin: part("a"), call: "run" }));
  expect(await off()).toEqual(["@acme/a"]);
  expect(await packages.remove(actor, "@acme/a")).toBe(true);
  expect(await off()).toEqual([]);
});
