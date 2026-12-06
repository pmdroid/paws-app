import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseConfigToml,
  emptyConfigFile,
  loadSettings,
  loadRuntime,
  readMergeSettings,
  settingsSectionsOf,
  useSettingsStore,
  type SettingSections,
} from "../src/config";
import type { Db } from "../src/db";
import { snapshotImplementationSkills } from "../src/acp";
import {
  handleMergeSettingsRequest,
  handleSkillSettingsRequest,
  handleTimeLimitSettingsRequest,
} from "../src/settings";
import { fakeSkillResolver } from "../src/skills";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { savedSettingsText, sectionSettings, seedSettings, readConfigText } from "./saved-settings";

const BOOTSTRAP = `[merge]
order = "queue"
`;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function instance(store: Db) {
  const home = tempHome();
  const configPath = home;
  const settings = await useSettingsStore(configPath, sectionSettings(store));
  cleanups.push(() => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  return { db: store, configPath, refresh: settings.refresh };
}

async function shared(): Promise<Db> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  return db;
}

function saveTimeLimits(configPath: string, implementationMinutes: number) {
  return handleTimeLimitSettingsRequest(
    new Request("http://127.0.0.1:8787/api/settings/time-limits", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      body: JSON.stringify({
        default: { implementationMinutes, fixesMinutes: 0, closeoutMinutes: 0 },
      }),
    }),
    { home: configPath, csrfToken: "csrf", role: "admin", audit: async () => {} },
  );
}

test("a config.toml with a [merge] section in PAWS_HOME changes nothing", async () => {
  const a = await instance(await shared());
  writeFileSync(
    join(a.configPath, "config.toml"),
    `${BOOTSTRAP}\n[merge.projects.abc]\nmain_moved = "ci"\n`,
  );
  expect(await savedSettingsText(a.db)).toBe("");
  expect(readConfigText(a.configPath)).toBe("");
  expect(loadSettings(a.configPath)).toEqual(emptyConfigFile());
  expect(loadRuntime({ PAWS_HOME: a.configPath }).linearTeam).toBeNull();
});

test("a setting saved through a Settings route is read back from the database after a restart", async () => {
  const db = await shared();
  const before = await instance(db);
  expect((await saveTimeLimits(before.configPath, 45))?.status).toBe(200);
  expect(existsSync(join(before.configPath, "config.toml"))).toBe(false);
  for (const cleanup of cleanups.splice(1).reverse()) await cleanup();
  const after = await instance(db);
  expect(existsSync(join(after.configPath, "config.toml"))).toBe(false);
  expect(loadSettings(after.configPath).timeLimits?.implementationMinutes).toBe(45);
});

test("a setting saved on instance A is read by instance B after its next refresh", async () => {
  const db = await shared();
  const a = await instance(db);
  const b = await instance(db);
  expect(loadSettings(b.configPath).timeLimits).toBeUndefined();

  expect((await saveTimeLimits(a.configPath, 45))?.status).toBe(200);
  expect(loadSettings(a.configPath).timeLimits?.implementationMinutes).toBe(45);
  expect(loadSettings(b.configPath).timeLimits).toBeUndefined();

  await b.refresh();
  expect(loadSettings(b.configPath).timeLimits?.implementationMinutes).toBe(45);
  expect(existsSync(join(a.configPath, "config.toml"))).toBe(false);

  expect((await saveTimeLimits(b.configPath, 30))?.status).toBe(200);
  await a.refresh();
  expect(loadSettings(a.configPath).timeLimits?.implementationMinutes).toBe(30);
});

test("a table-like line inside a multiline string is not read as a section", async () => {
  const a = await instance(await shared());
  const template = "Summarise the issue.\n[example]\nKeep it short.\n";
  await seedSettings(
    a.db,
    `[brief]\ntemplate = """\n${template}"""\n\n[queue]\nmax_running_per_owner = 2\n`,
  );
  await a.refresh();
  const text = readConfigText(a.configPath);
  expect(parseConfigToml(text).briefTemplate).toBe(template);
  expect(text).toContain("[queue]\nmax_running_per_owner = 2");
});

test("triple quotes in a comment or a one-line string do not hide later sections", async () => {
  for (const quote of ['"""', "'''"]) {
    const a = await instance(await shared());
    await seedSettings(
      a.db,
      `[merge]\norder = "ci-green" # see ${quote}\n\n[unknown]\nnote = "${quote === '"""' ? "'''" : '\\"\\"\\"'}"\n\n[queue]\nmax_running_per_owner = 2\n`,
    );
    await a.refresh();
    const text = readConfigText(a.configPath);
    expect(text).not.toContain("[unknown]");
    expect(text).toContain('order = "ci-green"');
    expect(text).toContain("max_running_per_owner = 2");
  }
});

function gatedStore(initial: string) {
  let stored = settingsSectionsOf(initial);
  let gate: PromiseWithResolvers<void> | null = null;
  let failure: Error | null = null;
  return {
    store: {
      async read() {
        const value = stored;
        if (failure !== null) throw failure;
        if (gate !== null) await gate.promise;
        return value;
      },
      async update(change: (current: SettingSections) => SettingSections) {
        stored = change(stored);
      },
    },
    hold() {
      gate = Promise.withResolvers<void>();
      return gate;
    },
    fail(error: Error) {
      failure = error;
    },
  };
}

async function gatedInstance(initial: string) {
  const home = tempHome();
  const configPath = home;
  const gated = gatedStore(initial);
  const settings = await useSettingsStore(configPath, gated.store);
  cleanups.push(() => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  return { configPath, settings, gated };
}

test("a refresh that read before a local save does not overwrite the save", async () => {
  const { configPath, settings, gated } = await gatedInstance('[merge]\norder = "ci-green"\n');
  const gate = gated.hold();
  const refreshing = settings.refresh();
  expect((await saveTimeLimits(configPath, 45))?.status).toBe(200);
  gate.resolve();
  await refreshing;
  expect(loadSettings(configPath).timeLimits?.implementationMinutes).toBe(45);
});

test("a failed refresh keeps the last settings", async () => {
  const { configPath, settings, gated } = await gatedInstance('[merge]\norder = "ci-green"\n');
  gated.fail(new Error("database unavailable"));
  await expect(settings.refresh()).rejects.toThrow("database unavailable");
  expect(readMergeSettings(loadSettings(configPath)).default.order).toBe("ci-green");
});

test("project skill roots save to the database and the next turn's skill loading uses them", async () => {
  const a = await instance(await shared());
  const home = a.configPath;
  const skills = (name: string) => {
    const root = join(home, name);
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "SKILL.md"), `# ${name}\n`);
    return root;
  };
  const otherRoot = skills("other");
  const savedRoot = skills("from-settings");
  const worktree = join(home, "worktree");
  mkdirSync(worktree);
  const audit: string[] = [];
  const request = (role: string, init?: RequestInit) =>
    handleSkillSettingsRequest(new Request("http://127.0.0.1:8787/api/settings/skills", init), {
      store: a.db,
      home: a.configPath,
      root: join(home, "skills"),
      resolver: fakeSkillResolver(),
      csrfToken: "csrf",
      role,
      audit: async (_action, subject) => {
        audit.push(subject);
      },
    });
  const put = (role: string, projectRoots: unknown) =>
    request(role, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      body: JSON.stringify({ projectRoots }),
    });
  const roots = async () =>
    ((await (await request("admin"))!.json()) as { projectRoots: unknown }).projectRoots;
  const loaded = async () =>
    new TextDecoder().decode(
      await snapshotImplementationSkills({ pawsRoot: home, worktree, repository: "acme/app" }),
    );

  expect(await roots()).toEqual({ projects: {} });
  expect(await loaded()).not.toContain("from-settings");

  expect((await put("member", { projects: { "acme/app": { root: savedRoot } } }))!.status).toBe(
    403,
  );
  for (const root of [
    "relative/skills",
    join(home, "missing"),
    join(otherRoot, "other", "SKILL.md"),
  ]) {
    const refused = await put("admin", { projects: { "acme/app": { root } } });
    expect(refused!.status).toBe(400);
    expect(((await refused!.json()) as { error: string }).error).toContain("acme/app root");
  }
  expect((await put("admin", { projects: { "not a repo": { root: savedRoot } } }))!.status).toBe(
    400,
  );
  expect(await savedSettingsText(a.db)).toBe("");

  expect((await put("admin", { projects: { "Acme/App": { root: savedRoot } } }))!.status).toBe(200);
  expect(audit).toEqual([`Set project skill roots: acme/app ${savedRoot}`]);
  expect(await savedSettingsText(a.db)).toContain(savedRoot);
  expect(await roots()).toEqual({ projects: { "acme/app": { root: savedRoot } } });
  expect(await loaded()).toContain("from-settings");
});

test("legacy repository settings load from Postgres but are omitted and rejected by the Merging API", async () => {
  const db = await shared();
  await seedSettings(
    db,
    `[merge]
order = "ci-green"
main_moved = "closeout"
ci_fix_attempts = 5
[merge.repositories."acme/web"]
packages = ["old/*"]
review_apps = ["old-review"]
suggested_findings = "off"
high_risk_paths = ["infra/**"]
[merge.projects.project]
lane = "project"
`,
  );
  const a = await instance(db);
  const options = { home: a.configPath, csrfToken: "csrf", role: "admin" };
  const get = () =>
    handleMergeSettingsRequest(new Request("http://localhost/api/settings/merging"), options);
  const put = (value: unknown) =>
    handleMergeSettingsRequest(
      new Request("http://localhost/api/settings/merging", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
        body: JSON.stringify(value),
      }),
      options,
    );
  const initial = {
    default: { order: "ci-green", mainMoved: "closeout" },
    projects: { project: { lane: "project" } },
  };
  const loaded = readMergeSettings(loadSettings(a.configPath));
  expect(loaded).toMatchObject({
    default: initial.default,
    projectLanes: { project: "project" },
    ciFixAttempts: 3,
  });
  const read = await get();
  expect(read?.status).toBe(200);
  const view = await read!.json();
  expect(view).toMatchObject(initial);
  expect(loaded).not.toHaveProperty("repositories");
  expect(view).not.toHaveProperty("repositories");

  const before = await savedSettingsText(db);
  const body = { default: { order: "queue", mainMoved: "ci" } };
  const rejected = await put({ ...body, repositories: { "acme/web": { packages: ["apps/*"] } } });
  expect(rejected?.status).toBe(400);
  expect(await rejected!.json()).toMatchObject({ error: expect.stringContaining("repositories") });
  expect(await savedSettingsText(db)).toBe(before);

  const saved = await put(body);
  expect(saved?.status).toBe(200);
  expect(await saved!.json()).toMatchObject({ ...body, projects: initial.projects });
  expect(await savedSettingsText(db)).not.toContain("repositories");
  const reopened = await instance(db);
  expect(readMergeSettings(loadSettings(reopened.configPath))).toMatchObject({
    ...body,
    projectLanes: { project: "project" },
    ciFixAttempts: 3,
  });
  expect((await put({ ...body, projects: {} }))?.status).toBe(200);
  expect(await (await get())!.json()).toMatchObject({ ...body, projects: {} });
});
