import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { createFakeNpmRegistry } from "../src/agent-catalog";
import { codeHostEngineOf } from "../src/code-host";
import { PgliteInUseError, putWorkspaceUser, type Db } from "../src/db";
import { linearEngineOf } from "../src/linear";
import {
  createPluginPackages,
  handlePluginPackages,
  pluginState,
  runPluginCli,
  startInstalledPlugins,
} from "../src/plugin-packages";
import { MOVED_PLUGINS } from "../src/plugins";
import { workspaceId } from "../src/workspace";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const scratch = (prefix = join(tmpdir(), "paws-plugin-file-")) => {
  const made = mkdtempSync(prefix);
  cleanups.push(() => rmSync(made, { recursive: true, force: true }));
  return made;
};

const NAME = "@acme/paws-tracker";
function source(folder: string, build: string, version = "1.0.0", name = NAME) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({ name, version, paws: { label: "Acme", entry: "index.js" } }),
  );
  writeFileSync(
    join(folder, "index.js"),
    `export default () => ({
      label: ${JSON.stringify(build)},
      start() {}, callback() {}, disconnect() {}, provider() {},
      definition: {
        kind: "issue-provider", name: "acme-tracker", apiVersion: 1,
        implementationVersion: "${version}", needs: [],
        configSchema: { type: "object", additionalProperties: false },
      },
    });`,
  );
  return folder;
}
async function paws(args: string[], store?: Db) {
  const out: string[] = [];
  const say = (text: string) => void out.push(text);
  const code = await runPluginCli(
    args,
    say,
    say,
    store && (async () => ({ store, close: async () => {} })),
  );
  return { code, text: out.join("\n") };
}
/* Why: Packed the way a plugin's author does it. */
async function packed(build: string, version?: string, name?: string) {
  const folder = source(scratch(), build, version, name);
  expect(await paws(["pack", folder])).toMatchObject({ code: 0 });
  const file = readdirSync(join(folder, "dist")).find((entry) => entry.endsWith(".tgz"))!;
  return { path: join(folder, "dist", file), bytes: readFileSync(join(folder, "dist", file)) };
}

async function fixture() {
  const { db, close } = await tempStore();
  cleanups.push(() => close());
  const { workspace, userId } = await workspaceWithRunners(db);
  const actor = { workspaceId: workspace.id, userId };
  const npm = createFakeNpmRegistry();
  const downloads = new Map<string, Uint8Array<ArrayBuffer>>();
  const packages = createPluginPackages({
    store: db,
    registry: npm.registry,
    now: () => NOW,
    fetch: async (url) => {
      const file = downloads.get(url.slice(url.lastIndexOf("/") + 1));
      return new Response(file ?? null, { status: file ? 200 : 404 });
    },
  });
  const publish = (bytes: Uint8Array, version = "1.0.0") => {
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    npm.publish(NAME, version, { publishedAt: NOW, integrity });
    downloads.set(`paws-tracker-${version}.tgz`, new Uint8Array(bytes));
  };
  const start = (store = db) =>
    startInstalledPlugins({
      store,
      folder: scratch(),
      off: false,
      integrations: {},
      githubSignIn: true,
      runsCodeHost: (plugin) => codeHostEngineOf(plugin) !== null,
      runsLinear: (plugin) => linearEngineOf(plugin) !== null,
    });
  const stored = async () =>
    (await packages.list()).map(({ manifest, source: from }) => `${manifest.version} ${from}`);
  return { db, actor, packages, publish, start, stored };
}
const audits = (db: Db) =>
  db.run((q) =>
    q.all(
      q.orm
        .select({
          userId: q.t.workspaceAccessAudit.userId,
          subject: q.t.workspaceAccessAudit.subject,
        })
        .from(q.t.workspaceAccessAudit)
        .where(eq(q.t.workspaceAccessAudit.action, "plugin.installed")),
    ),
  );

test("a plugin packs into one file that tar reads, and the command line installs it", async () => {
  const { db, stored, start } = await fixture();
  const { path } = await packed("first");
  expect(path).toEndWith("/acme-paws-tracker-1.0.0.tgz");
  const listed = Bun.spawnSync(["tar", "-tzf", path]);
  expect(listed.stdout.toString().trim().split("\n")).toEqual([
    "package/package.json",
    "package/plugin.js",
    "package/paws-plugin.json",
  ]);
  const installed = await paws(["install", path], db);
  expect(installed).toEqual({
    code: 0,
    text: "Installed Acme (acme-tracker) 1.0.0.\nStart or restart Paws to run it.",
  });
  expect(await stored()).toEqual(["1.0.0 file"]);
  const [audit] = await audits(db);
  expect(audit!.userId).toBeNull();
  expect(audit!.subject).toContain(`${NAME}@1.0.0 from a file on the command line, SHA-256 `);
  expect((await start()).issueSources.map(({ label }) => label)).toEqual(["first"]);
});

test("a new build of the same version takes the old one's place after a restart", async () => {
  const { db, actor, packages, stored, start } = await fixture();
  const state = async (running: Awaited<ReturnType<typeof start>>) => {
    const [{ manifest } = expect.unreachable()] = await packages.list();
    return pluginState(running, NAME, manifest.version, manifest.sha256).state;
  };
  const first = await packed("first");
  await packages.installFile(actor, first.bytes);
  const running = await start();
  await packages.installFile(actor, first.bytes);
  expect(await audits(db)).toHaveLength(1);
  expect(await state(running)).toBe("running");

  const folder = source(scratch(), "second");
  expect(await paws(["install", folder], db)).toMatchObject({ code: 0 });
  expect(await stored()).toEqual(["1.0.0 file"]);
  expect(await state(running)).toBe("waiting_for_restart");
  const restarted = await start();
  expect(restarted.issueSources.map(({ label }) => label)).toEqual(["second"]);
  expect(await state(restarted)).toBe("running");
  // Why: Another Paws process on the same database still runs the first build.
  expect(await state(running)).toBe("waiting_for_restart");
});

test("a connected app keeps answering while its new build waits for the restart", async () => {
  const { db, start } = await fixture();
  const app = (build: string) => {
    const folder = source(scratch(), build);
    const code = readFileSync(join(folder, "index.js"), "utf8");
    writeFileSync(
      join(folder, "index.js"),
      code
        .replace("issue-provider", "connected-app")
        .replace("provider()", "handle()")
        .replace(/configSchema: .*,/, ""),
    );
    return folder;
  };
  await paws(["install", app("first")], db);
  const running = await start();
  await paws(["install", app("second")], db);
  expect(await running.connectedApps![0]!.current()).toBe(true);
});

test("npm and a file replace each other, and only a file may change a version's content", async () => {
  const { actor, packages, publish, stored, start } = await fixture();
  const wanted = { package: NAME, version: "1.0.0" };
  const [released, mine] = [await packed("released"), await packed("mine")];
  const runs = async () => (await start()).issueSources.map(({ label }) => label);
  publish(released.bytes);
  await packages.install(actor, wanted);
  await packages.installFile(actor, mine.bytes);
  expect(await stored()).toEqual(["1.0.0 file"]);
  expect(await runs()).toEqual(["mine"]);

  await packages.install(actor, wanted);
  expect(await stored()).toEqual(["1.0.0 npm"]);
  expect(await runs()).toEqual(["released"]);
  publish(mine.bytes);
  await expect(packages.install(actor, wanted)).rejects.toThrow("Integrity changed");
  expect(await runs()).toEqual(["released"]);

  await packages.installFile(actor, released.bytes);
  expect(await stored()).toEqual(["1.0.0 file"]);
  publish(released.bytes);
  await packages.install(actor, wanted);
  expect(await stored()).toEqual(["1.0.0 npm"]);
});

test("a version that is still stored can be chosen again", async () => {
  const { actor, packages, publish, stored, start } = await fixture();
  const [old, next] = [await packed("old"), await packed("next", "1.1.0")];
  publish(old.bytes);
  await packages.install(actor, { package: NAME, version: "1.0.0" });
  await packages.installFile(actor, next.bytes);
  expect(await stored()).toEqual(["1.0.0 npm", "1.1.0 file"]);
  await packages.install(actor, { package: NAME, version: "1.0.0" });
  expect(await stored()).toEqual(["1.1.0 file", "1.0.0 npm"]);
  expect((await start()).issueSources.map(({ label }) => label)).toEqual(["old"]);
});

test("a file that isn't a sound plugin installs nothing", async () => {
  const { db, actor, packages } = await fixture();
  const { bytes } = await packed("first");
  const refused = async (file: Uint8Array, reason: string) =>
    expect(packages.installFile(actor, file)).rejects.toThrow(reason);
  await refused(Buffer.from("PK\u0003\u0004"), "This isn't a plugin file");
  await refused(bytes.subarray(0, 200), "damaged");
  await refused(gzipSync(Buffer.alloc(1024)), "isn't a Paws plugin");
  await refused(Buffer.alloc(10 * 1024 * 1024 + 1), "larger than 10 MB");
  expect(await packages.list()).toEqual([]);
  await packages.installFile(actor, bytes);
  await refused((await packed("copy", "1.0.0", "copycat")).bytes, `${NAME} already provides`);

  const reserved = source(scratch(), "jira");
  const code = readFileSync(join(reserved, "index.js"), "utf8");
  writeFileSync(join(reserved, "index.js"), code.replace("acme-tracker", "jira"));
  const missing = join(scratch(), "missing.tgz");
  const tried = await paws(["install", reserved, missing], db);
  expect(tried.code).toBe(1);
  expect(tried.text).toContain(`The ID "jira" belongs to one of Paws' own plugins.`);
  expect(tried.text).toContain(`${missing}: There is no such file or folder.`);
  expect(await packages.list()).toHaveLength(1);
});

test("a build stored while Paws starts is the one that runs", async () => {
  const { db, actor, packages, start } = await fixture();
  await packages.installFile(actor, (await packed("first")).bytes);
  const next = (await packed("second")).bytes;
  let reads = 0;
  const run = db.run.bind(db);
  const store = Object.assign(Object.create(db) as typeof db, {
    run: async (steps: Parameters<typeof run>[0]) => {
      if (++reads === 2) await packages.installFile(actor, next);
      return run(steps);
    },
  });
  const started = await start(store);
  expect(started.issueSources.map(({ label }) => label)).toEqual(["second"]);
  expect(started.starts.get(NAME)).toMatchObject([{ problem: null }]);
});

test("the command line opens no new database, and says when it takes a version from npm", async () => {
  const { db, actor, packages, publish } = await fixture();
  const { path, bytes } = await packed("first");
  const out: string[] = [];
  const say = (text: string) => void out.push(text);
  expect(await runPluginCli(["install", path], say, say, async () => null)).toBe(1);
  expect(out).toEqual([expect.stringContaining("There is no Paws database here.")]);
  publish(bytes);
  await packages.install(actor, { package: NAME, version: "1.0.0" });
  const tried = await paws(["install", path], db);
  expect(tried.text).toContain("It replaces the same version from npm.");
});

test("the command line says when Paws still uses its own database", async () => {
  const { path } = await packed("first");
  const out: string[] = [];
  const say = (text: string) => void out.push(text);
  const inUse = async () => {
    throw new PgliteInUseError("data", 1);
  };
  expect(await runPluginCli(["install", path], say, say, inUse)).toBe(1);
  expect(out).toEqual([
    "Paws is running. Stop it first, or install the file under Workspace › Plugins.",
  ]);
});

test("only an admin's page installs a file, and it says that it came from one", async () => {
  const { db, actor, packages } = await fixture();
  const { bytes } = await packed("first");
  const member = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "member",
    name: "Member",
    email: "member@example.invalid",
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      workspaceId: actor.workspaceId,
      userId: member,
      role: "member",
      source: "linear",
      active: 1,
      checkedAt: NOW,
    }),
  );
  const call = (
    file: Uint8Array | null,
    { userId = actor.userId, csrf = "token", query = "" } = {},
  ) =>
    handlePluginPackages(
      new Request(`http://127.0.0.1/api/settings/plugin-packages${query}`, {
        method: file ? "POST" : "GET",
        headers: { "content-type": "application/gzip", "x-paws-csrf": csrf },
        ...(file ? { body: new Uint8Array(file) } : {}),
      }),
      {
        store: db,
        packages,
        installed: {
          off: false,
          issueSources: [],
          agentProviders: [],
          vmProviders: [],
          exporters: [],
          stages: [],
          starts: new Map(),
        },
        csrfToken: "token",
        principal: { workspaceId: actor.workspaceId, userId } as Parameters<
          typeof handlePluginPackages
        >[1]["principal"],
      },
    );
  expect((await call(bytes, { userId: member })).status).toBe(403);
  expect((await call(bytes, { csrf: "wrong" })).status).toBe(403);
  expect((await call(Buffer.alloc(10 * 1024 * 1024 + 1))).status).toBe(413);
  expect((await call(Buffer.from("PK"))).status).toBe(400);
  expect(await (await call(bytes, { query: "?preview=1" })).json()).toEqual({
    preview: {
      package: NAME,
      version: "1.0.0",
      id: "acme-tracker",
      kind: "issue-provider",
      label: "Acme",
      needs: [],
    },
  });
  expect(await packages.list()).toEqual([]);
  expect((await call(bytes)).status).toBe(200);
  expect(await (await call(null)).json()).toMatchObject({
    plugins: [{ package: NAME, source: "file", state: "waiting_for_restart" }],
  });
  expect((await audits(db))[0]).toMatchObject({
    userId: actor.userId,
    subject: expect.stringMatching(/^@acme\/paws-tracker@1\.0\.0 from a file, SHA-256 /),
  });
});

test("a check installs from a file and starts, unless it needs what Paws can't give it", async () => {
  const { packages, actor, start } = await fixture();
  const check = async (needs: string[]) => {
    const folder = source(scratch(), "Shelf check", "1.0.0", "@acme/paws-shelf");
    writeFileSync(
      join(folder, "index.js"),
      `export default () => ({
        phase: "verify",
        async run() { return { kind: "pass", evidence: [] }; },
        definition: {
          kind: "stage", name: "verify-shelf", apiVersion: 1,
          implementationVersion: "1.0.0", needs: ${JSON.stringify(needs)},
          configSchema: { type: "object", additionalProperties: false },
        },
      });`,
    );
    expect(await paws(["pack", folder])).toMatchObject({ code: 0 });
    const file = readdirSync(join(folder, "dist")).find((entry) => entry.endsWith(".tgz"))!;
    return readFileSync(join(folder, "dist", file));
  };
  await expect(packages.installFile(actor, await check(["runChecks"]))).rejects.toThrow(
    "runChecks",
  );
  await packages.installFile(actor, await check([]));
  const { stages } = await start();
  expect(stages.map(({ plugin }) => plugin.definition.name)).toEqual(["verify-shelf"]);
});

test("every package of ours installs from its folder and starts", async () => {
  const { db, start } = await fixture();
  const root = resolve(import.meta.dir, "../packages");
  const folders = MOVED_PLUGINS.map((moved) =>
    join(root, moved.package.replace("@pmdroid/paws-", "")),
  );
  expect(await paws(["install", ...folders], db)).toMatchObject({ code: 0 });
  const started = [...(await start()).starts];
  expect(started).toHaveLength(folders.length);
  expect(started.flatMap(([, tried]) => tried.map(({ problem }) => problem))).toEqual(
    folders.map(() => null),
  );
}, 60_000);
