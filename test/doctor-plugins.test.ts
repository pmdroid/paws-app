import { expect, test } from "bun:test";
import {
  createPluginCheckCache,
  groupPluginChecks,
  runningPlugins,
  storedPluginCheckRows,
  type DoctorCheck,
  type InstalledPlugin,
} from "../src/doctor";

const plugin = (pluginId: string, kind: string, change: Partial<InstalledPlugin> = {}) => ({
  package: `@acme/paws-plugin-${pluginId}`,
  kind,
  pluginId,
  label: pluginId.charAt(0).toUpperCase() + pluginId.slice(1),
  version: "1.0.0",
  problem: null,
  ...change,
});

const brief = (rows: readonly DoctorCheck[]) =>
  rows.map(({ name, ok, plugin: section }) => ({ name, ok, plugin: section?.id ?? null }));

test("each installed plugin gets its own rows, and rows of plugins that aren't installed go", () => {
  const rows: DoctorCheck[] = [
    { name: "git", ok: true, detail: "/usr/bin/git" },
    { name: "github", ok: true, detail: "app 1" },
    { name: "github-webhook", ok: false, detail: "no delivery" },
    { name: "deploy-lag", ok: true, note: true, detail: "can't check", owner: "code-host" },
    { name: "boat", ok: true, detail: "token present and readable" },
    { name: "jira-site", ok: true, detail: "acme", owner: "issue-provider:jira" },
    { name: "Hoot sign-ins", ok: false, detail: "revoke" },
    { name: "linear", ok: true, note: true, detail: "not connected", owned: true },
  ];
  const grouped = groupPluginChecks({
    rows,
    plugins: [
      plugin("github", "code-host"),
      plugin("boat", "vm-provider"),
      plugin("claude", "agent-provider"),
    ],
  });
  expect(brief(grouped)).toEqual([
    { name: "git", ok: true, plugin: null },
    { name: "Hoot sign-ins", ok: false, plugin: null },
    { name: "boat", ok: true, plugin: "vm-provider:boat" },
    { name: "plugin:agent-provider:claude", ok: true, plugin: "agent-provider:claude" },
    { name: "github", ok: true, plugin: "code-host:github" },
    { name: "github-webhook", ok: false, plugin: "code-host:github" },
    { name: "deploy-lag", ok: true, plugin: "code-host:github" },
  ]);
  expect(grouped.find(({ name }) => name.startsWith("plugin:"))?.detail).toBe(
    "Version 1.0.0 is running.",
  );
  expect(grouped.some((row) => "owner" in row)).toBe(false);
});

test("a plugin that didn't start shows why and nothing else, and one that is off shows nothing", () => {
  const grouped = groupPluginChecks({
    rows: [
      { name: "github-app", ok: true, detail: "app 1" },
      { name: "boat", ok: true, detail: "token present and readable" },
    ],
    plugins: [
      plugin("github", "code-host", { problem: "The plugin failed to start." }),
      plugin("boat", "vm-provider"),
    ],
    off: new Set(["vm-provider:boat"]),
    checkedAt: new Map([["code-host", 5]]),
  });
  expect(grouped).toEqual([
    {
      name: "plugin:code-host:github",
      label: "Plugin",
      ok: false,
      detail: "Version 1.0.0: The plugin failed to start.",
      plugin: { id: "code-host:github", label: "Github", version: "1.0.0", checkedAt: 5 },
    },
  ]);
});

test("the version that runs counts, and without one the last version tried says why", () => {
  const start = (version: string, problem: string | null) => ({
    version,
    sha256: "a",
    problem,
    kind: "vm-provider",
    pluginId: "boat",
    label: "Boat",
  });
  const plugins = runningPlugins(
    new Map([
      ["@acme/boat", [start("2.0.0", "broken"), start("1.0.0", null)]],
      ["@acme/other", [start("1.0.0", "broken"), start("1.1.0", "still broken")]],
    ]),
  );
  expect(plugins.map(({ package: name, version, problem }) => [name, version, problem])).toEqual([
    ["@acme/boat", "1.0.0", null],
    ["@acme/other", "1.1.0", "still broken"],
  ]);
});

test("a stored setup check becomes a row for its result and one for each fact", () => {
  const rows = storedPluginCheckRows([
    {
      name: "network:tailscale",
      state: "limited",
      message: "The OAuth client works, but it can't read the policy.",
      facts: [
        { name: "sign_in", text: "The OAuth client signs in.", level: "ok" },
        { name: "tag_owners", text: "tag:paws-runner has no owner.", level: "warn" },
        { name: "auth_keys", text: "The client can't make keys.", level: "error" },
      ],
      checkedAt: 1,
    },
    { name: "boat", state: "rejected", message: "boat refused the key.", facts: [], checkedAt: 2 },
  ]);
  expect(
    rows.map(({ name, label, ok, warn, owner }) => [name, label, ok, warn ?? false, owner]),
  ).toEqual([
    ["tailscale-check", "Setup check", true, true, "network:tailscale"],
    ["tailscale-sign_in", "Sign in", true, false, "network:tailscale"],
    ["tailscale-tag_owners", "Tag owners", true, true, "network:tailscale"],
    ["tailscale-auth_keys", "Auth keys", false, false, "network:tailscale"],
    ["boat-check", "Setup check", false, false, "vm-provider:boat"],
  ]);
});

test("the cache keeps an answer until it is old or a fresh one is asked for", async () => {
  let clock = 0;
  let runs = 0;
  const cache = createPluginCheckCache({ ttlMs: 100, now: () => clock });
  const read = (fresh = false) => cache.read("github", fresh, async () => ++runs);
  expect(await read()).toEqual({ value: 1, at: 0 });
  clock = 50;
  expect(await read()).toEqual({ value: 1, at: 0 });
  expect(await read(true)).toEqual({ value: 2, at: 50 });
  clock = 200;
  expect(await read()).toEqual({ value: 3, at: 200 });
  cache.forget();
  expect(await read()).toEqual({ value: 4, at: 200 });
  await expect(cache.read("broken", false, () => Promise.reject(new Error("no")))).rejects.toThrow(
    "no",
  );
  expect(await cache.read("broken", false, async () => "works")).toEqual({
    value: "works",
    at: 200,
  });
});
