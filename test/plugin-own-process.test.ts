import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listOutbox, OutboxDispatcher, setPluginChangesSteps } from "../src/db";
import { createExtensions, type OwnEvent } from "../src/extensions";
import { createOwnExtensions } from "../src/extensions/own";
import { createPluginGuard, turnOnAgainSteps } from "../src/plugin-guard";
import { pluginState, startInstalledPlugins } from "../src/plugin-packages";
import { buildPluginPackage } from "../src/plugin-packages/build";
import type { PluginStart } from "../src/plugin-packages/startup";
import { createPluginPageRoute } from "../src/plugin-pages";
import type { Extension, PluginMember } from "../src/plugins";
import { repositoryFile } from "./extension-site";
import { installPackagedPlugin, storePlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { seedWork } from "./plugin-rows-fixture";
import { waitFor } from "./wait-for";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const NAME = "@acme/paws-notes";
const principal = { workspaceId: "w", userId: "admin" };

/* Why: The plugin is built, stored and started the way Paws does it, so each call really crosses to its process. */
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "paws-own-process-"));
  const { db, close } = await tempStore();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), close);
  await seedWork(db);
  const source = join(dir, "notes");
  mkdirSync(source);
  await Bun.write(
    join(source, "package.json"),
    JSON.stringify({
      ...{ name: NAME, version: "1.0.0" },
      paws: { label: "Notes", entry: "index.ts" },
    }),
  );
  const fixture = join(import.meta.dir, "fixtures/plugin-own-process.ts");
  await Bun.write(
    join(source, "index.ts"),
    `export { default } from ${JSON.stringify(fixture)};\n`,
  );
  await buildPluginPackage(source);
  const dist = join(source, "dist");
  await storePlugin(
    db,
    await Bun.file(join(dist, "paws-plugin.json")).json(),
    await Bun.file(join(dist, "plugin.js")).bytes(),
  );
  const plugins = await startInstalledPlugins({ store: db, folder: dir, off: false });
  const running = () => plugins.ownExtensions!;
  expect([...plugins.starts.values()].flat()).toMatchObject([{ problem: null }]);
  expect(running()).toHaveLength(1);
  const { data } = running()[0]!.extension;
  const own = createOwnExtensions(db, dir, running);
  const stored = async () => {
    const paws = own.pawsOf(
      running()[0]!,
      {
        ...{ workspaceId: "w", place: { repository: "acme/app" }, values: {} },
        signal: AbortSignal.timeout(20_000),
      },
      [],
    );
    const { rows } = await (paws as typeof paws & { data: Stored }).data.list(data![0]!);
    return rows.map(({ value }) => value as { title: string; pid?: number });
  };
  return { db, dir, own, plugins, running, stored };
}
type Stored = { list(of: object): Promise<{ rows: { value: unknown }[] }> };

const review = (id: string, findings: number): OwnEvent<"review.completed"> => ({
  ...{ name: "review.completed", id, at: 5 },
  data: {
    ...{ itemId: "one", repository: "acme/app", head: "a".repeat(40) },
    findings: Array.from({ length: findings }, () => ({
      ...{ key: "k", review: "api", severity: "P2" as const, location: "a.ts:2" },
      ...{ explanation: "Words", reason: "pre-existing" as const },
    })),
  },
});

test("events reach the plugin's process, and one that never ends is tried again later", async () => {
  const { db, dir, running, stored } = await setup();
  const extensions = createExtensions(db, dir, [], running);
  let at = Date.now();
  const dispatcher = new OutboxDispatcher(db, { now: () => at, mono: () => at });
  dispatcher.setTargetHandler("extension", extensions.deliverEvent);
  const deliver = async (event: OwnEvent<"review.completed">) => {
    const { saveSteps } = await extensions.reviewed("w", repositoryFile(["notes"]), event);
    await db.transaction(saveSteps);
    at += 1;
    await dispatcher.tick();
    await dispatcher.idle();
    return (await listOutbox(db)).find(({ payload }) => JSON.stringify(payload).includes(event.id));
  };
  expect(await deliver(review("good", 1))).toMatchObject({ status: "sent" });
  const [first] = await stored();
  expect(first!.title).toBe("Reviewed");
  expect(first!.pid).toBeNumber();
  expect(first!.pid).not.toBe(process.pid);

  expect(await deliver(review("stuck", 0))).toMatchObject({ status: "pending", attempts: 1 });
  expect(await deliver(review("after", 1))).toMatchObject({ status: "sent" });
  const pids = (await stored()).map(({ pid }) => pid);
  expect(new Set(pids).size).toBe(2);
}, 60_000);

test("tools answer from the plugin's process, and stop with the agent's turn", async () => {
  const { db, dir, running, stored } = await setup();
  const extensions = createExtensions(db, dir, [], running);
  const change = { id: "extension:notes", changes: true, expectedRevision: 0 };
  expect(await db.transaction((q) => setPluginChangesSteps(q, principal, change, 1))).toMatchObject(
    { status: 200 },
  );
  const stop = new AbortController();
  const { hostTools } = await extensions.forRun({
    ...{ workspaceId: "w", itemId: "one", runId: "run", repository: "acme/app" },
    ...{ role: "implementer", checks: false, file: repositoryFile(["notes"]) },
    ...{ skillNames: async () => new Set<string>(), signal: stop.signal },
  });
  const call = (name: string, what: string) => hostTools!.call(`notes__${name}`, { what });

  expect(await call("note", "Own")).toEqual({ text: "saved", isError: false });
  const counted = (await call("count", "now")).text;
  expect(counted).toMatch(/^1 in \d+$/);
  expect(counted).not.toBe(`1 in ${process.pid}`);
  // Security: A tool that only reads can't write from its process either.
  expect(await call("count", "write")).toEqual({ text: "The tool failed.", isError: true });

  // Why: The note was saved before the crash, so nobody may repeat the call.
  for (let i = 0; i < 2; i++) expect((await call("note", "crash")).text).toStartWith("Uncertain");
  const recounted = (await call("count", "now")).text;
  expect(recounted).toMatch(/^2 in \d+$/);
  expect(recounted.split(" ")[2]).not.toBe(counted.split(" ")[2]);
  expect((await stored()).map(({ title }) => title).sort()).toEqual(["Own", "crash"]);

  const waiting = call("count", "wait");
  // Why: An answer to a later call shows that the first one has arrived.
  await call("count", "now");
  stop.abort();
  const started = Date.now();
  expect(await waiting).toMatchObject({ isError: true });
  expect(Date.now() - started).toBeLessThan(1_000);
}, 60_000);

test("a plugin whose process ends three times in a short time stays off until an admin turns it on", async () => {
  const { db, plugins, running } = await setup();
  const crash = async () => {
    const extension: Extension = running()[0]!.extension;
    const { run } = extension.page!.buttons!.crash!;
    await expect((run as (...args: unknown[]) => Promise<unknown>)({}, {})).rejects.toThrow(
      "The plugin's process ended. It ended on its own (exit code 1).",
    );
  };
  const state = () => {
    const [{ version, sha256 }] = plugins.starts.get(NAME) as [PluginStart];
    return pluginState(plugins, NAME, version, sha256);
  };
  await crash();
  await crash();
  await plugins.sync();
  expect(state()).toEqual({ state: "running", problem: null });
  await crash();
  await waitFor(() => plugins.starts.get(NAME)?.[0]?.turnedOff);
  expect(running()).toEqual([]);
  expect(state().state).toBe("turned_off");
  expect(state().problem).toContain(
    'its process ended 3 times within 10 minutes, the last time with: "It ended on its own (exit code 1)."',
  );
  // Invariant: A restart, or another server on the same database, doesn't start it either.
  await plugins.sync("failed");
  expect(state().state).toBe("turned_off");

  await db.transaction((q) => turnOnAgainSteps(q, principal, NAME, Date.now()));
  await plugins.sync();
  expect(state()).toEqual({ state: "running", problem: null });
  await crash();
  await plugins.sync();
  expect(running()).toHaveLength(1);
}, 60_000);

test("a button changes its row from the plugin's process, and a crash leaves the row alone", async () => {
  const { db, dir, own, running, stored } = await setup();
  const extensions = createExtensions(db, dir, [], running);
  await db.transaction(
    (await extensions.reviewed("w", repositoryFile(["notes"]), review("one", 1))).saveSteps,
  );
  const dispatcher = new OutboxDispatcher(db, { now: Date.now, mono: Date.now });
  dispatcher.setTargetHandler("extension", extensions.deliverEvent);
  await dispatcher.tick();
  await dispatcher.idle();
  const route = createPluginPageRoute({ store: db, extensions: own, starts: () => new Map() });
  const send = async (path: string, body?: object) => {
    const response = await route(
      new Request(`https://paws.example.test/api/plugin-pages/notes${path}`, {
        ...(body && { method: "POST", body: JSON.stringify(body) }),
        headers: { "content-type": "application/json" },
      }),
      { principal: { ...principal, role: "admin" }, sessionIds: ["item:one"] },
    );
    return response!.json() as ReturnType<typeof JSON.parse>;
  };
  const press = async (button: string, revision: number, form = {}) => {
    const row = (await send("")).rows[0].id;
    return send("/press", { id: crypto.randomUUID(), row, revision, button, form });
  };
  expect((await press("rename", 1, { title: "Renamed" })).result.kind).toBe("saved");
  expect(await stored()).toMatchObject([{ title: "Renamed" }]);
  expect((await press("crash", 2)).result.kind).toBe("uncertain");
  expect((await press("rename", 2, { title: "Again" })).result.kind).toBe("saved");
  expect(await stored()).toMatchObject([{ title: "Again" }]);
}, 60_000);

test("MCP access answers a member's program from its own process, and Workflows runs under the guard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paws-own-process-"));
  const { db, close } = await tempStore();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), close);
  await seedWork(db);
  for (const name of ["mcp-access", "workflows"]) await installPackagedPlugin(db, name);
  const guard = createPluginGuard({ command: null });
  const guarded: string[] = [];
  const watch: typeof guard.watch = (plugin, about) => {
    guarded.push(about.package);
    return guard.watch(plugin, about);
  };
  const plugins = await startInstalledPlugins({
    ...{ store: db, folder: dir, off: false },
    guard: { ...guard, watch },
  });
  const running = () => plugins.ownExtensions!;
  expect(running()).toHaveLength(2);
  expect(guarded).toEqual(["@pmdroid/paws-plugin-workflows"]);
  const { signedIn } = createExtensions(db, dir, [], running);
  const capacity = {
    generatedAt: "2026-12-31T00:00:00.000Z",
    evidence: { state: "fresh", observedAt: null },
    ...{ slots: null, runners: { online: 2, total: 3 }, accounts: [] },
    waiting: { slot: 1, quota: 0, runner: 0 },
  };
  const member = {
    may: { change: false, control: false },
    ...{ work: {}, files: {}, capacity: async () => capacity },
  } as unknown as PluginMember;
  const client = new Client({ name: "paws-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://127.0.0.1/requests/mcp-access"), {
      fetch: async (url, init) =>
        (await signedIn.answer(
          { workspaceId: "w", name: "mcp-access", member },
          new Request(url.toString(), init),
        )) as Response,
    }),
  );
  const answer = await client.callTool({ name: "get_capacity", arguments: {} });
  await client.close();
  expect(answer.structuredContent).toEqual(capacity);
}, 60_000);
