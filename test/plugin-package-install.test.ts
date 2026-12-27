import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { createFakeNpmRegistry } from "../src/agent-catalog";
import {
  beginImplementRun,
  bindWorkItemRepository,
  createAgentAccount,
  insertQueuedItem,
  openVmAllocationsSteps,
  pluginPackageSteps,
  putWorkspaceUser,
  saveCloseoutPolicySummarySteps,
  saveRunProfileSteps,
  recordRunnerHostStatusSteps,
  saveVmHostSteps,
  type Db,
} from "../src/db";
import {
  createPluginPackages,
  handlePluginPackages,
  movedPluginChecks,
} from "../src/plugin-packages";
import {
  BUNDLED_PLUGINS,
  MOVED_PLUGINS,
  SHIPPED_PLUGIN_IDS,
  type MovedPlugin,
} from "../src/plugins";
import { workspaceId } from "../src/workspace";
import { refreshCloseoutPolicySummary } from "../src/loop";
import { archive, type Entry } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { seed, withoutForeignKeys } from "./pglite-fixtures";
import { vmAllocationChecks } from "../src/issue-vm";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

const sha = (kind: "sha256" | "sha512", value: string | Uint8Array, as: "hex" | "base64") =>
  createHash(kind).update(value).digest(as);

const NAME = "@acme/paws-tracker";
const CODE = "globalThis.pluginRan = true; export default () => null;";
function packageFiles(
  change: { manifest?: Record<string, unknown>; extra?: Entry[]; code?: string } = {},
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
    sha256: sha("sha256", CODE, "hex"),
    ...change.manifest,
  };
  return [
    { path: "package/package.json", body: "{}" },
    { path: "package/paws-plugin.json", body: JSON.stringify(manifest) },
    { path: "package/plugin.js", body: change.code ?? CODE },
    ...(change.extra ?? []),
  ];
}

async function fixture(
  moved: Pick<
    Parameters<typeof createPluginPackages>[0],
    "moved" | "bundled" | "savedVmKeys" | "running"
  > = {},
) {
  const { db, close } = await tempStore();
  cleanups.push(() => close());
  const { workspace, userId, pair } = await workspaceWithRunners(db);
  const npm = createFakeNpmRegistry();
  const files = new Map<string, () => Response>();
  const downloads: string[] = [];
  const packages = createPluginPackages({
    store: db,
    registry: npm.registry,
    baseUrl: "https://registry.test",
    now: () => NOW,
    timeoutMs: 5_000,
    ...moved,
    fetch: async (url, init) => {
      expect(init.redirect).toBe("error");
      downloads.push(url);
      return files.get(url)?.() ?? new Response(null, { status: 404 });
    },
  });
  const publish = (content: Entry[], name = NAME, version = "1.0.0", integrity?: string) => {
    const bytes = archive(content);
    npm.publish(name, version, {
      publishedAt: NOW,
      integrity: integrity ?? `sha512-${sha("sha512", bytes, "base64")}`,
    });
    files.set(
      `https://registry.test/${name}/-/${name.split("/").at(-1)}-${version}.tgz`,
      () => new Response(new Uint8Array(bytes)),
    );
  };
  const actor = { workspaceId: workspace.id, userId };
  return { db, actor, npm, files, downloads, packages, publish, pair };
}
const stored = (db: Db, version = "1.0.0") => db.run((q) => pluginPackageSteps(q, NAME, version));
const audits = (db: Db) =>
  db.run((q) =>
    q.all(
      q.orm
        .select({
          action: q.t.workspaceAccessAudit.action,
          subject: q.t.workspaceAccessAudit.subject,
        })
        .from(q.t.workspaceAccessAudit),
    ),
  );
const wanted = { package: NAME, version: "1.0.0" };

test("a plugin is downloaded once, checked, stored and audited, and its code doesn't run", async () => {
  const { db, actor, packages, publish, downloads } = await fixture();
  publish(packageFiles());
  const [first, second] = await Promise.all([
    packages.install(actor, wanted),
    packages.install(actor, wanted),
  ]);
  expect(first).toEqual(second);
  expect(await packages.install(actor, wanted)).toEqual(first);
  expect(downloads.length).toBeLessThanOrEqual(2);
  const row = await stored(db);
  expect(new TextDecoder().decode(row!.code)).toBe(CODE);
  expect(row).toMatchObject({ pluginId: "acme-tracker", installedBy: actor.userId });
  expect(await packages.list()).toHaveLength(1);
  expect((await audits(db)).filter(({ action }) => action.startsWith("plugin."))).toEqual([
    { action: "plugin.installed", subject: `${NAME}@1.0.0` },
  ]);
  expect(globalThis).not.toHaveProperty("pluginRan");
});

test("a bad package is refused and nothing is stored", async () => {
  const { db, actor, packages, publish, files } = await fixture();
  const refuse = async (message: string) => {
    await expect(packages.install(actor, wanted)).rejects.toThrow(message);
    expect(await stored(db)).toBeNull();
  };
  await refuse("npm has no version 1.0.0");
  publish(packageFiles(), NAME, "1.0.0", `sha512-${"A".repeat(86)}==`);
  await refuse("doesn't match the checksum that npm lists");
  publish(packageFiles(), NAME, "1.0.0", "sha1-abc");
  await refuse("no SHA-512 checksum");
  publish(packageFiles({ code: "changed" }));
  await refuse("doesn't match the checksum in its manifest");
  publish(packageFiles({ extra: [{ path: "package/link", type: "2" }] }));
  await refuse("contains a link");
  publish(packageFiles({ extra: [{ path: "package/../../etc/passwd", body: "x" }] }));
  await refuse("unsafe path");
  publish(packageFiles({ extra: [{ path: "package/plugin.js", body: "x" }] }));
  await refuse("contains a file twice");
  publish(
    packageFiles({ extra: [{ path: "package/zeros", body: new Uint8Array(13 * 1024 * 1024) }] }),
  );
  await refuse("damaged or too large");
  publish([{ path: "package/package.json", body: "{}" }]);
  await refuse("isn't a Paws plugin");
  publish(packageFiles({ manifest: { version: "2.0.0" } }));
  await refuse("names another package or version");
  publish(packageFiles({ manifest: { id: "sample-host", kind: "code-host" } }));
  await refuse("can't install plugins of this kind yet");
  publish(packageFiles({ manifest: { id: "parquet", kind: "exporter" } }));
  await refuse("belongs to one of Paws' own plugins");
  publish(packageFiles({ manifest: { id: "github", kind: "code-host" } }));
  await refuse("belongs to one of Paws' own plugins");
  publish(packageFiles({ manifest: { id: "linear" } }));
  await refuse("belongs to one of Paws' own plugins");

  publish(packageFiles());
  const url = "https://registry.test/@acme/paws-tracker/-/paws-tracker-1.0.0.tgz";
  files.set(url, () => new Response(new Uint8Array(10 * 1024 * 1024 + 1)));
  await refuse("larger than 10 MB");
  files.set(url, () => {
    throw new Error("connection reset");
  });
  await refuse("could not download the package");
});

test("a download that never ends is stopped", async () => {
  const { db, actor, npm, publish } = await fixture();
  publish(packageFiles());
  const slow = createPluginPackages({
    store: db,
    registry: npm.registry,
    timeoutMs: 20,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) =>
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason)),
      ),
  });
  await expect(slow.install(actor, wanted)).rejects.toThrow("could not download the package");
});

test("only an exact version is accepted, and a version never changes its content", async () => {
  const { actor, packages, publish } = await fixture();
  for (const version of ["latest", "^1.0.0", "1.x", ""])
    await expect(packages.install(actor, { package: NAME, version })).rejects.toThrow(
      "exact version",
    );
  await expect(
    packages.install(actor, { package: "https://evil.test/x", version: "1.0.0" }),
  ).rejects.toThrow("npm package name");
  publish(packageFiles());
  await packages.install(actor, wanted);
  publish(packageFiles({ extra: [{ path: "package/README.md", body: "new" }] }));
  await expect(packages.install(actor, wanted)).rejects.toThrow("Integrity changed");
  publish(packageFiles({ manifest: { version: "1.1.0" } }), NAME, "1.1.0");
  await packages.install(actor, { package: NAME, version: "1.1.0" });
  expect((await packages.list()).map(({ manifest }) => manifest.version)).toEqual([
    "1.0.0",
    "1.1.0",
  ]);
  publish(packageFiles({ manifest: { package: "copycat" } }), "copycat");
  await expect(packages.install(actor, { package: "copycat", version: "1.0.0" })).rejects.toThrow(
    `${NAME} already provides`,
  );
});

test("an upgrade is newer than its predecessor even when the clock stands still", async () => {
  const { actor, packages, publish } = await fixture();
  for (const version of ["1.0.0", "2.0.0"]) {
    publish(packageFiles({ manifest: { version } }), NAME, version);
    await packages.install(actor, { package: NAME, version });
  }
  const [first, second] = await packages.list();
  expect(second!.installedAt).toBeGreaterThan(first!.installedAt);
});

test("a plugin in use can't be removed", async () => {
  const { db, actor, packages, publish } = await fixture();
  publish(packageFiles());
  await packages.install(actor, wanted);
  const source = (state: "connected" | "disconnected") => ({
    id: "install",
    workspaceId: actor.workspaceId,
    source: "acme-tracker",
    instance: "acme",
    state,
    accountId: "acme",
    createdAt: NOW,
    updatedAt: NOW,
  });
  await seed(db, (q) => q.orm.insert(q.t.issueSourceInstall).values(source("connected")));
  await expect(packages.remove(actor, NAME)).rejects.toThrow("still connected");
  for (const change of [{ id: "different" }, { kind: "vm-provider" }]) {
    const version = "2.0.0";
    publish(packageFiles({ manifest: { version, ...change } }), NAME, version);
    await expect(packages.install(actor, { package: NAME, version })).rejects.toThrow(
      "same plugin",
    );
    expect(await stored(db, version)).toBeNull();
  }
  await seed(db, (q) =>
    q.orm
      .update(q.t.issueSourceInstall)
      .set({ state: "disconnected" })
      .where(eq(q.t.issueSourceInstall.id, "install")),
  );
  expect(await packages.remove(actor, NAME)).toBe(true);
  expect(await packages.remove(actor, NAME)).toBe(false);
  expect(await audits(db)).toContainEqual({ action: "plugin.removed", subject: NAME });
});

test("a check installs like other plugins, and stays while open work needs it", async () => {
  const { db, actor, packages, publish } = await fixture();
  const check = (version: string, needs: string[]) =>
    packageFiles({ manifest: { version, kind: "stage", id: "acme-check", needs } });
  publish(check("1.0.0", ["runChecks", "storeEvidence"]));
  await expect(packages.install(actor, wanted)).rejects.toThrow(
    "This plugin needs runChecks. Paws can't give a check that yet.",
  );
  publish(check("1.1.0", ["storeEvidence"]), NAME, "1.1.0");
  const install = () => packages.install(actor, { package: NAME, version: "1.1.0" });
  await install();

  const { id } = await insertQueuedItem(db, { id: "item", branchName: "paws/item" });
  const { run } = await beginImplementRun(db, id, NOW);
  const refused = () =>
    expect(packages.remove(actor, NAME)).rejects.toThrow("Open work still needs this check.");
  await bindWorkItemRepository(db, id, {
    owner: "Pmdroid",
    repo: "Paws-App",
    remoteUrl: "https://github.test/Pmdroid/Paws-App",
  });
  const summary = (stages: string[], readAt: number) =>
    db.run((q) =>
      saveCloseoutPolicySummarySteps(q, {
        workspaceId: actor.workspaceId,
        repository: REPOSITORY,
        commit: "a",
        readAt,
        summary: { ok: true, commit: "a", rerun: null, checks: [], stages },
      }),
    );
  await summary(["other", "acme-check"], NOW);
  await refused();
  const later = NOW + 7 * 60 * 60_000;
  const refresh = (now: number) =>
    refreshCloseoutPolicySummary({
      store: db,
      pawsRoot: "/unused",
      github: () => {
        throw new Error("GitHub is down");
      },
      signal: new AbortController().signal,
      now,
      resolveRepository: () => ({ owner: "pmdroid", repo: "paws-app", remoteUrl: "" }),
    });
  expect(await refresh(NOW + 1)).toBe(false);
  // Why: An unreadable policy must not free a plugin that open work still needs.
  expect(await refresh(later)).toBe(true);
  await refused();
  await summary(["other"], later + 1);
  expect(await refresh(later + 2)).toBe(false);
  await seed(db, (q) =>
    q.orm.update(q.t.closeoutPolicySummary).set({ summary: { ok: true, commit: "a", checks: [] } }),
  );
  // Why: An older Paws saved no stage names, so its summary is read again at once.
  expect(await refresh(later + 2)).toBe(true);
  expect(await packages.remove(actor, NAME)).toBe(true);

  await install();
  const pipeline = [{ stageId: "acme-check", config: {}, implementationVersion: "1.1.0" }];
  await db.run((q) => saveRunProfileSteps(q, run.id, { pipeline }, NOW));
  await refused();
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state: "cancelled" }).where(eq(q.t.workItem.id, id)),
  );
  expect(await packages.remove(actor, NAME)).toBe(true);
});

test("the API is for admins, and with two workspaces for nobody", async () => {
  const { db, actor, packages, publish } = await fixture({ moved: [] });
  publish(packageFiles());
  const call = (method: string, body?: unknown, options: { userId?: string; csrf?: string } = {}) =>
    handlePluginPackages(
      new Request("http://127.0.0.1/api/settings/plugin-packages", {
        method,
        headers: { "content-type": "application/json", "x-paws-csrf": options.csrf ?? "token" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
        principal: {
          workspaceId: actor.workspaceId,
          userId: options.userId ?? actor.userId,
        } as Parameters<typeof handlePluginPackages>[1]["principal"],
      },
    );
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
  const list = async (userId?: string) =>
    (await call("GET", undefined, userId ? { userId } : {})).json();
  expect(await list(member)).toMatchObject({
    canInstall: false,
    plugins: [],
    moved: [],
    available: [],
  });
  expect(await list()).toMatchObject({ canInstall: true });
  expect((await call("POST", wanted, { userId: member })).status).toBe(403);
  await expect(packages.install({ ...actor, userId: member }, wanted)).rejects.toThrow(
    "Only an admin",
  );
  expect((await call("POST", wanted, { csrf: "wrong" })).status).toBe(403);
  expect((await call("POST", { package: NAME })).status).toBe(400);
  expect((await call("POST", { ...wanted, preview: true }, { userId: member })).status).toBe(403);
  expect(await (await call("POST", { ...wanted, preview: true })).json()).toEqual({
    preview: {
      ...wanted,
      id: "acme-tracker",
      kind: "issue-provider",
      label: "Acme",
      needs: [],
    },
  });
  expect(await packages.list()).toEqual([]);
  expect((await call("POST", wanted)).status).toBe(200);
  expect(await (await call("GET")).json()).toMatchObject({
    plugins: [
      { package: NAME, version: "1.0.0", id: "acme-tracker", state: "waiting_for_restart" },
    ],
  });

  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({ id: workspaceId(), name: "Second", createdAt: NOW }),
  );
  expect(await list()).toMatchObject({ canInstall: false });
  const refused = await call("DELETE", { package: NAME });
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain("more than one workspace");
  expect(await stored(db)).not.toBeNull();
});

test("every plugin listed as included is one that no package can replace", () => {
  for (const { kind, id } of BUNDLED_PLUGINS) expect(SHIPPED_PLUGIN_IDS[kind]).toContain(id);
});

test("a moved plugin keeps its reserved ID", () => {
  for (const { kind, id } of MOVED_PLUGINS) expect(SHIPPED_PLUGIN_IDS[kind]).toContain(id);
});

const movedTracker = (release: MovedPlugin["release"]): MovedPlugin => ({
  kind: "issue-provider",
  id: "acme-tracker",
  label: "Acme",
  package: NAME,
  release,
});
const connect = (db: Db, workspace: string) =>
  seed(db, (q) =>
    q.orm.insert(q.t.issueSourceInstall).values({
      id: "install",
      workspaceId: workspace,
      source: "acme-tracker",
      instance: "acme",
      state: "connected",
      accountId: "acme",
      createdAt: NOW,
      updatedAt: NOW,
    }),
  );
const integrity = `sha512-${sha("sha512", archive(packageFiles()), "base64")}`;

test("a moved plugin is offered only while it is used and its package isn't installed", async () => {
  const release = { version: "1.0.0", integrity };
  for (const ships of [true, false]) {
    const { db, actor, packages, publish } = await fixture({
      moved: [movedTracker(release)],
      bundled: ships ? [{ kind: "issue-provider", id: "acme-tracker" }] : [],
    });
    publish(packageFiles());
    const before = await packages.moved();
    expect(before.inUse).toEqual([]);
    expect(before.available.map(({ package: name }) => name)).toEqual(ships ? [] : [NAME]);
    await connect(db, actor.workspaceId);
    const offered = (await packages.moved()).inUse;
    expect(offered).toEqual([
      {
        kind: "issue-provider",
        id: "acme-tracker",
        label: "Acme",
        package: NAME,
        version: "1.0.0",
        bundled: ships,
      },
    ]);
    expect(movedPluginChecks(offered).map(({ ok }) => ok)).toEqual(ships ? [] : [false]);
    await packages.install(actor, wanted);
    expect(await packages.moved()).toEqual({ inUse: [], available: [] });
    const kept = await db.run((q) => q.all(q.orm.select().from(q.t.issueSourceInstall)));
    expect(kept.map(({ state }) => state)).toEqual(["connected"]);
  }
});

test("the agents' notice names the VMs and VM hosts whose runner can't take packages", async () => {
  const claude = {
    kind: "agent-provider",
    id: "claude",
    label: "Claude",
    package: "@pmdroid/paws-plugin-claude",
  } as const;
  const { db, actor, packages, pair } = await fixture({
    moved: [{ ...claude, release: { version: "1.0.0", integrity } }],
    bundled: [claude],
  });
  await withoutForeignKeys(db);
  const other = workspaceId();
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({ id: other, name: "Other", createdAt: NOW }),
  );
  const old = "0.1.149";
  const add = async (
    name: string,
    version: string | null,
    isolation: "none" | "issue_vm" = "issue_vm",
    change: { workspaceId?: string; revokedAt?: number } = {},
  ) => {
    const id = await pair(name, 1, null, isolation);
    const sample = version ? { runnerVersion: version } : {};
    await db.transaction((q) => recordRunnerHostStatusSteps(q, id, sample, NOW));
    if (Object.keys(change).length)
      await seed(db, (q) => q.orm.update(q.t.runner).set(change).where(eq(q.t.runner.id, id)));
    return id;
  };
  await add("vm", old);
  await add("new-vm", "0.1.150");
  await add("silent", null);
  await add("personal", old, "none");
  await add("deleted", old, "issue_vm", { revokedAt: NOW });
  await add("elsewhere", old, "issue_vm", { workspaceId: other });
  const host = await add("host", old, "none");
  await db.run((q) =>
    saveVmHostSteps(q, {
      vmVcpus: 2,
      vmMemoryGb: 4,
      vmDiskGb: 40,
      reserveVcpus: 1,
      reserveMemoryGb: 1,
      slotCap: null,
      runnerId: host,
      updatedAt: NOW,
      updatedBy: actor.userId,
    }),
  );
  const response = await handlePluginPackages(
    new Request("http://127.0.0.1/api/settings/plugin-packages"),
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
      principal: actor as Parameters<typeof handlePluginPackages>[1]["principal"],
    },
  );
  expect(await response.json()).toMatchObject({
    moved: [{ id: "claude", version: "1.0.0", bundled: true }],
    outdatedRunners: ["host", "vm"],
  });
});

test("a moved plugin without a release is named only once Paws no longer ships it", async () => {
  for (const ships of [true, false]) {
    const { db, actor, packages } = await fixture({
      moved: [movedTracker(null)],
      bundled: ships ? [{ kind: "issue-provider", id: "acme-tracker" }] : [],
    });
    expect((await packages.moved()).available.map(({ version }) => version)).toEqual(
      ships ? [] : [null],
    );
    await connect(db, actor.workspaceId);
    const { inUse } = await packages.moved();
    expect(inUse.map(({ version }) => version)).toEqual(ships ? [] : [null]);
    expect(movedPluginChecks(inUse).map(({ detail }) => detail)).toEqual(
      ships ? [] : [expect.stringContaining(`install ${NAME} from a file`)],
    );
  }
});

test("a saved key counts as use of a VM provider", async () => {
  const keys: string[] = [];
  const { packages } = await fixture({
    moved: [{ ...movedTracker({ version: "1.0.0", integrity }), kind: "vm-provider", id: "acme" }],
    savedVmKeys: () => keys,
  });
  expect((await packages.moved()).inUse).toEqual([]);
  keys.push("acme");
  expect((await packages.moved()).inUse.map(({ id }) => id)).toEqual(["acme"]);
});

test("a moved plugin whose checksum on npm changed is refused", async () => {
  const { db, actor, packages, publish } = await fixture({
    moved: [movedTracker({ version: "1.0.0", integrity: "sha512-other" })],
  });
  publish(packageFiles());
  await expect(packages.install(actor, wanted)).rejects.toThrow("differs from the one");
  expect(await stored(db)).toBeNull();
});

test("only Jira's own package provides Jira, and it stays while connected", async () => {
  let running = true;
  const { db, actor, packages, publish } = await fixture({ running: () => running });
  const jira = "@pmdroid/paws-plugin-jira";
  publish(packageFiles({ manifest: { id: "jira" } }));
  await expect(packages.install(actor, wanted)).rejects.toThrow("Paws' own plugins");
  publish(packageFiles({ manifest: { id: "linear", package: jira } }), jira);
  await expect(packages.install(actor, { package: jira, version: "1.0.0" })).rejects.toThrow(
    "Paws' own plugins",
  );
  publish(packageFiles({ manifest: { id: "jira", package: jira } }), jira);
  await packages.install(actor, { package: jira, version: "1.0.0" });
  await seed(db, (q) =>
    q.orm.insert(q.t.issueSourceInstall).values({
      id: "install",
      workspaceId: actor.workspaceId,
      source: "jira",
      instance: "jira",
      state: "connected",
      accountId: "acme",
      createdAt: NOW,
      updatedAt: NOW,
    }),
  );
  await expect(packages.remove(actor, jira)).rejects.toThrow("still connected");
  // Why: With PAWS_PLUGINS=off nothing can disconnect Jira, so a package that stops Paws has to go anyway.
  running = false;
  expect(await packages.remove(actor, jira)).toBe(true);
  const kept = await db.run((q) => q.all(q.orm.select().from(q.t.issueSourceInstall)));
  expect(kept.map(({ state }) => state)).toEqual(["connected"]);
});

test("only our own package installs as Claude, and removing it keeps the accounts", async () => {
  const { db, actor, packages, publish } = await fixture();
  const claude = "@pmdroid/paws-plugin-claude";
  const manifest = { kind: "agent-provider", id: "claude" };
  publish(packageFiles({ manifest }));
  await expect(packages.install(actor, wanted)).rejects.toThrow("Paws' own plugins");
  publish(packageFiles({ manifest: { ...manifest, package: claude } }), claude);
  await packages.install(actor, { package: claude, version: "1.0.0" });
  await createAgentAccount(db, {
    workspaceId: actor.workspaceId,
    ownerUserId: actor.userId,
    agent: "claude",
    label: "Claude",
    now: NOW,
  });
  expect(await packages.remove(actor, claude)).toBe(true);
  const accounts = await db.run((q) => q.all(q.orm.select().from(q.t.agentAccount)));
  expect(accounts).toMatchObject([{ agent: "claude", label: "Claude" }]);
});

test("Hetzner's own package stays while a server is open, because the bundled copy may not read its settings", async () => {
  const { db, actor, packages, publish } = await fixture();
  const hetzner = "@pmdroid/paws-plugin-hetzner";
  publish(
    packageFiles({ manifest: { kind: "vm-provider", id: "hetzner", package: hetzner } }),
    hetzner,
  );
  await packages.install(actor, { package: hetzner, version: "1.0.0" });
  await withoutForeignKeys(db);
  await seed(db, (q) =>
    q.orm.insert(q.t.issueVm).values({
      id: "vm",
      workspaceId: actor.workspaceId,
      itemId: "item",
      memberUserId: actor.userId,
      provider: "hetzner",
      state: "awake",
      createdAt: NOW,
      stateAt: NOW,
    }),
  );
  await seed(db, (q) =>
    q.orm.insert(q.t.hetznerAllocation).values({
      vmId: "vm",
      generation: 1,
      installationId: "paws-1",
      serverType: "cpx22",
      location: "hel1",
      hourlyUsdMicros: 42000,
      startedAt: NOW,
    }),
  );
  expect(await db.run((q) => openVmAllocationsSteps(q, "hetzner"))).toHaveLength(1);
  await expect(packages.remove(actor, hetzner)).rejects.toThrow("open billing record");
  await db.run((q) =>
    q.exec(q.orm.update(q.t.hetznerAllocation).set({ endedAt: NOW, cleanup: "deleted" })),
  );
  expect(await packages.remove(actor, hetzner)).toBe(true);
});

test("an open charge outlives the VM row's live state and keeps the plugin installed", async () => {
  const { db, actor, packages, publish } = await fixture();
  publish(packageFiles({ manifest: { kind: "vm-provider", id: "acme" } }));
  await packages.install(actor, wanted);
  await withoutForeignKeys(db);
  await seed(db, (q) =>
    q.orm.insert(q.t.issueVm).values({
      id: "vm",
      workspaceId: actor.workspaceId,
      itemId: "item",
      memberUserId: actor.userId,
      provider: "acme",
      state: "deleted",
      deletedAt: NOW,
      createdAt: NOW,
      stateAt: NOW,
    }),
  );
  await seed(db, (q) =>
    q.orm.insert(q.t.hetznerAllocation).values({
      vmId: "vm",
      generation: 1,
      installationId: "plugin:acme",
      serverType: "acme-server",
      location: "region",
      hourlyUsdMicros: 50000,
      startedAt: NOW,
    }),
  );
  await expect(packages.remove(actor, NAME)).rejects.toThrow("acme-server");
  expect(await stored(db)).not.toBeNull();
  expect(await vmAllocationChecks(db, [], actor.workspaceId)).toMatchObject([
    { name: "VM plugin acme", ok: false, detail: expect.stringContaining("acme-server") },
  ]);
  expect(await vmAllocationChecks(db, [], "other")).toEqual([]);
  expect(await vmAllocationChecks(db, ["acme"])).toEqual([]);
  await db.run((q) =>
    q.exec(q.orm.update(q.t.hetznerAllocation).set({ endedAt: NOW, cleanup: "not_allocated" })),
  );
  expect(await vmAllocationChecks(db, [])).toEqual([]);
  expect(await packages.remove(actor, NAME)).toBe(true);
});
