import { noPlugins } from "./no-plugins";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  createFakeNpmRegistry,
  createPluginPackages,
  handlePluginPackages,
  runPluginCli,
} from "../src/plugin-packages";
import type { Db } from "../src/db";
import { startPaws } from "../src/index";
import { createPluginClone } from "../src/plugin-packages/clone";
import { MOVED_PLUGINS, type MovedPlugin } from "../src/plugins";
import { migratedHome } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const scratch = () => {
  const made = mkdtempSync(join(tmpdir(), "paws-plugin-clone-"));
  cleanups.push(() => rmSync(made, { recursive: true, force: true }));
  return made;
};

const NAME = "@pmdroid/paws-plugin-acme";
const own: MovedPlugin = {
  kind: "issue-provider",
  id: "acme-tracker",
  label: "Acme",
  package: NAME,
  release: null,
};

async function packed(build: string, version = "1.0.0", id = own.id) {
  const folder = scratch();
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({ name: NAME, version, paws: { label: "Acme", entry: "index.js" } }),
  );
  writeFileSync(
    join(folder, "index.js"),
    `export default () => ({
      label: ${JSON.stringify(build)},
      start() {}, callback() {}, disconnect() {}, provider() {},
      definition: {
        kind: "issue-provider", name: "${id}", apiVersion: 1,
        implementationVersion: "${version}", needs: [],
      },
    });`,
  );
  const out = scratch();
  const said: string[] = [];
  const say = (text: string) => void said.push(text);
  expect([await runPluginCli(["pack", "--out", out, folder], say, say), said]).toEqual([
    0,
    [expect.stringContaining(`: ${out}/pmdroid-paws-plugin-acme-${version}.tgz`)],
  ]);
  return new Uint8Array(readFileSync(join(out, `pmdroid-paws-plugin-acme-${version}.tgz`)));
}

async function fixture(options: Partial<Parameters<typeof createPluginPackages>[0]> = {}) {
  const { db, close } = await tempStore();
  cleanups.push(() => close());
  const { workspace, userId } = await workspaceWithRunners(db);
  const actor = { workspaceId: workspace.id, userId };
  const built = { version: "1.0.0" as string | null, file: await packed("first"), builds: 0 };
  const packages = createPluginPackages({
    store: db,
    registry: createFakeNpmRegistry().registry,
    now: () => NOW,
    moved: [own],
    clone: {
      version: async (name) => (name === NAME ? built.version : null),
      pack: async () => {
        built.builds++;
        return built.file;
      },
    },
    ...options,
  });
  const call = async (body?: unknown) => {
    const response = await handlePluginPackages(
      new Request("http://127.0.0.1/api/settings/plugin-packages", {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", "x-paws-csrf": "token" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      {
        store: db,
        packages,
        installed: noPlugins,
        csrfToken: "token",
        principal: actor as Parameters<typeof handlePluginPackages>[1]["principal"],
      },
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { db, actor, packages, built, call };
}
const audits = (db: Db) =>
  db.run((q) =>
    q.all(
      q.orm
        .select({ subject: q.t.workspaceAccessAudit.subject })
        .from(q.t.workspaceAccessAudit)
        .where(eq(q.t.workspaceAccessAudit.action, "plugin.installed")),
    ),
  );

test("a plugin that isn't on npm is built from the source of this Paws, and again to update it", async () => {
  const { db, built, call } = await fixture();
  expect((await call()).body).toMatchObject({
    available: [{ package: NAME, version: "1.0.0", source: "clone" }],
    plugins: [],
  });
  const wanted = { package: NAME, source: "clone" };
  const installed = { package: NAME, version: "1.0.0" };
  expect(await call(wanted)).toEqual({ status: 200, body: { installed, unchanged: false } });
  expect((await call()).body).toMatchObject({
    available: [],
    plugins: [{ ...installed, source: "clone", rebuildable: true, state: "waiting_for_restart" }],
  });
  expect(await call(wanted)).toEqual({ status: 200, body: { installed, unchanged: true } });
  built.file = await packed("second");
  expect((await call(wanted)).body).toEqual({ installed, unchanged: false });
  const subjects = (await audits(db)).map(({ subject }) => subject);
  expect(subjects).toHaveLength(2);
  expect(subjects[0]).toStartWith(`${NAME}@1.0.0 from this Paws' own source, SHA-256 `);
});

test("a plugin that came from a file keeps its version until an admin picks another", async () => {
  const { packages, actor, call } = await fixture();
  await packages.installFile(actor, Buffer.from(await packed("newer", "2.0.0")));
  expect((await call()).body).toMatchObject({
    plugins: [{ version: "2.0.0", source: "file", rebuildable: false }],
  });
});

test("npm takes over once a version is on it, and without the source only a file helps", async () => {
  const release = { version: "2.0.0", integrity: "sha512-x" };
  const published = await fixture({ moved: [{ ...own, release }] });
  expect((await published.packages.moved()).available).toMatchObject([
    { version: "2.0.0", source: "npm" },
  ]);
  expect((await published.packages.rebuildable()).size).toBe(0);
  const binary = await fixture();
  binary.built.version = null;
  expect((await binary.packages.moved()).available).toMatchObject([
    { version: null, source: null },
  ]);
  for (const { call, built } of [published, binary]) {
    expect(await call({ package: NAME, source: "clone" })).toEqual({
      status: 400,
      body: { error: "Paws can't build this plugin from its own source here." },
    });
    expect(built.builds).toBe(0);
  }
});

test("only Paws' own plugins are built, and only as themselves", async () => {
  const { packages, actor, built } = await fixture();
  await expect(packages.installClone(actor, "@acme/other")).rejects.toThrow("can't build");
  const stranger = { ...actor, userId: "stranger" };
  await expect(packages.installClone(stranger, NAME)).rejects.toThrow("Only an admin");
  expect(built.builds).toBe(0);
  built.file = await packed("other", "1.0.0", "another-tracker");
  await expect(packages.installClone(actor, NAME)).rejects.toThrow("The build gave another plugin");
  expect(await packages.list()).toEqual([]);
});

test("the clone has every plugin that Paws offers, under its fixed name", async () => {
  const clone = createPluginClone();
  for (const { package: name } of MOVED_PLUGINS)
    expect([name, await clone.version(name)]).toEqual([name, expect.any(String)]);
  for (const name of ["@acme/paws-plugin-boat", "@pmdroid/paws-plugin-none"])
    expect(await clone.version(name)).toBeNull();
  expect(await createPluginClone({ root: null }).version(MOVED_PLUGINS[0]!.package)).toBeNull();
});

test("a build gets no settings of Paws, and one that fails or hangs says so", async () => {
  const root = scratch();
  const folder = join(root, "packages/plugin-acme");
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, ".env"), "FROM_ENV_FILE=1");
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({ name: NAME, version: "1.0.0", paws: { label: "Acme", entry: "index.js" } }),
  );
  const program = (code: string) => writeFileSync(join(root, "src/index.ts"), code);
  process.env.PAWS_TEST_SECRET = "hidden";
  cleanups.push(() => delete process.env.PAWS_TEST_SECRET);
  program(`console.error("env " + Object.keys(process.env).sort().join(" ")); process.exit(1);`);
  const failure = await createPluginClone({ root })
    .pack(NAME)
    .catch((error: Error) => error.message);
  expect(failure).toContain(`Paws couldn't build ${NAME}.`);
  expect(failure).toContain("env HOME PATH TMPDIR");
  expect(failure).not.toContain("PAWS_TEST_SECRET");
  expect(failure).not.toContain("FROM_ENV_FILE");
  program("await new Promise(() => setInterval(() => {}, 1000));");
  await expect(createPluginClone({ root, timeoutMs: 300 }).pack(NAME)).rejects.toThrow(
    "took too long",
  );
});

test("a local Paws offers what it can use, installs it with one request and runs it after a restart", async () => {
  const env = localEnv(await migratedHome());
  const open = async () => {
    const paws = await startPaws(env);
    cleanups.push(() => paws.stop());
    const { request } = await openLocalPaws(paws.server);
    const call = async (init?: RequestInit) => {
      const answer = await request("/api/settings/plugin-packages", init);
      return { status: answer.status, body: (await answer.json()) as never };
    };
    return { paws, call };
  };
  const first = await open();
  const { body } = (await first.call()) as {
    body: { available: { label: string; source: string }[] };
  };
  expect(body.available.map(({ label }) => label)).toEqual([
    "JavaScript and TypeScript",
    "Python",
    "Go",
    "Rust",
    "Ruby",
    "Budget alerts for chat",
    "Budget alerts by email",
    "Rule suggestions",
    "Accessibility",
    "Screenshot comparison",
    "Page speed",
    "Security scan",
    "High-risk files",
    "Agent pictures",
    "Findings",
    "Workflows",
    "Issue match",
    "Pylon",
    "Tailscale",
    "1Password",
    "MCP servers",
    "MCP access",
    "Default branch CI",
    "Sentry",
    "Cost export",
    "OpenTelemetry",
    "GitHub",
    "Hoot",
    "Boat",
    "exe.dev",
    "Hetzner",
    "GitHub Issues",
    "Jira",
    "Linear",
    "Claude",
    "Codex",
    "OpenCode",
    "models.dev",
    "Anthropic",
    "OpenAI",
    "OpenRouter",
    "OpenCode Console",
    "Google AI plan",
  ]);
  expect(new Set(body.available.map(({ source }) => source))).toEqual(new Set(["clone"]));
  const name = "@pmdroid/paws-plugin-boat";
  const install = (wanted: string) =>
    first.call({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ package: wanted, source: "clone" }),
    });
  expect((await install("@pmdroid/paws-plugin-unknown")).status).toBe(400);
  expect(await install(name)).toMatchObject({
    status: 200,
    body: { installed: { package: name }, unchanged: false },
  });
  await first.paws.stop();
  expect((await (await open()).call()).body).toMatchObject({
    plugins: [{ package: name, source: "clone", state: "running" }],
  });
}, 60_000);
