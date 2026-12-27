import { describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import {
  databaseUrlOf,
  emptyConfigFile,
  ensureLayout,
  integrationEnvironment,
  loadSettings,
  loadEnv,
  loadRuntime,
  parseConfigToml,
  pawsPaths,
  signInModeOf,
  startupSettings,
  useMemorySettings,
} from "../src/config";
import { DEFAULT_MAX_AWAKE_MS } from "../src/core";
import { tempHome } from "./helpers";

describe("config", () => {
  test("older plugins never receive the retired App environment settings", () => {
    const env = {
      LINEAR_CLIENT_ID: "old-id",
      LINEAR_CLIENT_SECRET: "old-secret",
      LINEAR_WEBHOOK_SECRET: "old-hook",
      GITHUB_APP_ID: "12",
      PAWS_GITHUB_CLIENT_ID: "app-id",
      PAWS_GITHUB_CLIENT_SECRET: "secret",
      GITHUB_APP_PRIVATE_KEY_PATH: "path",
      GITHUB_WEBHOOK_SECRET: "old",
      GITHUB_APP_INSTALLATION_ID: "45",
      PAWS_WEBHOOKS: "1",
      LINEAR_TEAM: "team",
    };
    expect(integrationEnvironment(env)).toEqual({ PAWS_WEBHOOKS: "1", LINEAR_TEAM: "team" });
    expect(env.LINEAR_CLIENT_ID).toBe("old-id");
  });
  test("a saved Closeout policy root is ignored", () => {
    const MERGE = '[merge]\nmain_moved = "closeout"\n';
    const paths = pawsPaths(tempHome());
    ensureLayout(paths);
    useMemorySettings(
      paths.home,
      `[closeout]\nprojects = { "acme/one" = { policy_root = "policies/one" } }\n\n${MERGE}`,
    );
    expect(loadSettings(paths.home)).toEqual(parseConfigToml(MERGE));
  });
  test("defaults to localhost and ~/.paws", () => {
    const env = loadEnv({});
    expect(env.host).toBe("127.0.0.1");
    expect(env.port).toBe(8787);
    expect(env.home.endsWith(".paws")).toBe(true);
    expect(env.githubAppId).toBeNull();
  });

  test("tasks default to three hours and retain explicit time limits", () => {
    const paths = pawsPaths(tempHome());
    ensureLayout(paths);
    expect(loadRuntime({ PAWS_HOME: paths.home }).maxAwakeMs).toBe(3 * 60 * 60 * 1000);
    expect(loadRuntime({ PAWS_HOME: paths.home, PAWS_MAX_AWAKE_MS: "7200000" }).maxAwakeMs).toBe(
      2 * 60 * 60 * 1000,
    );
  });

  test("only GitHub and local mode can be selected", () => {
    expect(signInModeOf({})).toBeNull();
    expect(signInModeOf({ PAWS_SIGN_IN: "github" })).toBe("github");
    expect(signInModeOf({ PAWS_SIGN_IN: "local" })).toBe("local");
    for (const value of ["linear", "unknown"]) {
      expect(() => signInModeOf({ PAWS_SIGN_IN: value })).toThrow(
        'PAWS_SIGN_IN must be "github" or "local".',
      );
    }
  });

  test("reads deployment overrides, ignores GitHub App variables and rejects a bad port", () => {
    const env = loadEnv({
      PAWS_HOME: "/tmp/paws-home",
      PAWS_HOST: "127.0.0.1",
      PAWS_PORT: "0",
      PAWS_PUBLIC_URL: "https://example.ngrok-free.app",
      GITHUB_APP_ID: "1",
      GITHUB_APP_INSTALLATION_ID: "2",
      GITHUB_APP_PRIVATE_KEY_PATH: "/tmp/key.pem",
      GITHUB_WEBHOOK_SECRET: "gh",
    });
    expect(env).toMatchObject({
      home: "/tmp/paws-home",
      port: 0,
      publicUrl: "https://example.ngrok-free.app",
      githubAppId: null,
      githubWebhookSecret: null,
    });
    expect(() => loadEnv({ PAWS_PORT: "nope" })).toThrow(/PAWS_PORT/);
  });

  test("layout paths and secret directory mode", () => {
    const home = tempHome();
    const paths = pawsPaths(home);
    expect(paths.secretsDir).toBe(join(home, "secrets"));
    expect(paths.worktreesDir).toBe(join(home, "worktrees"));
    ensureLayout(paths);
    ensureLayout(paths);
    expect(statSync(paths.secretsDir).mode & 0o777).toBe(0o700);
    expect(statSync(paths.home).mode & 0o777).toBe(0o700);
  });

  test("a home with no saved settings is empty", () => {
    const home = tempHome();
    const paths = pawsPaths(home);
    expect(loadSettings(paths.home)).toEqual(emptyConfigFile());
  });

  test("startup values come from their variables", () => {
    const home = tempHome();
    ensureLayout(pawsPaths(home));
    expect(databaseUrlOf({ PAWS_HOME: home })).toBeNull();
    expect(startupSettings({ PAWS_HOME: home }).publicUrl).toBeNull();
    const runtime = loadRuntime({ PAWS_HOME: home });
    expect(runtime.configError).toBeNull();
    expect(runtime.databaseUrl).toBeNull();
    expect(runtime.repos).toEqual([]);
    expect(runtime.publicUrl).toBeNull();
    expect(runtime.webhooks).toBe(false);
    expect(runtime.maxAwakeMs).toBe(DEFAULT_MAX_AWAKE_MS);

    const set = loadRuntime({
      PAWS_HOME: home,
      PAWS_DATABASE_URL: "postgres://env@localhost/paws",
      PAWS_WEBHOOKS: "1",
      PAWS_GITHUB_REPOS: "acme/env",
      PAWS_PUBLIC_URL: "https://env.example",
    });
    expect(set).toMatchObject({
      databaseUrl: "postgres://env@localhost/paws",
      webhooks: true,
      repos: ["acme/env"],
      publicUrl: "https://env.example",
    });
  });

  test("a local Paws takes webhooks at a port of their own with an https address", () => {
    const load = (port?: string, url?: string) =>
      loadRuntime({
        PAWS_HOME: tempHome(),
        PAWS_PORT: "8787",
        ...(port === undefined ? {} : { PAWS_WEBHOOK_PORT: port }),
        ...(url === undefined ? {} : { PAWS_WEBHOOK_URL: url }),
      }).localWebhooks;
    const url = "https://agentbox.example.ts.net";
    expect(load()).toBeNull();
    expect(load("8790", `${url}/`)).toEqual({ port: 8790, url });
    expect(load("8790", `${url}:8443`)).toEqual({ port: 8790, url: `${url}:8443` });
    expect(() => load("8790")).toThrow("together");
    expect(() => load(undefined, url)).toThrow("together");
    expect(() => load("8787", url)).toThrow("must differ from the dashboard's port");
    for (const port of ["-1", "65536", "8790.5", "port"])
      expect(() => load(port, url)).toThrow("PAWS_WEBHOOK_PORT must be an integer");
    for (const address of [
      "http://agentbox.example.ts.net",
      "agentbox.example.ts.net",
      `${url}/webhooks`,
      `${url}/?a=1`,
      "https://user:fixture@agentbox.example.ts.net",
    ])
      expect(() => load("8790", address)).toThrow("https address without a path");
    const off = { PAWS_WEBHOOK_PORT: "8790", PAWS_WEBHOOK_URL: url, PAWS_WEBHOOKS: "0" };
    expect(loadRuntime({ PAWS_HOME: tempHome(), ...off }).localWebhooks).toBeNull();
  });
  test("PAWS_WEBHOOKS turns the inbound webhook routes on and off", () => {
    const home = tempHome();
    ensureLayout(pawsPaths(home));
    for (const value of ["1", "true"])
      expect(loadRuntime({ PAWS_HOME: home, PAWS_WEBHOOKS: value }).webhooks).toBe(true);
    for (const value of ["0", "false", ""])
      expect(loadRuntime({ PAWS_HOME: home, PAWS_WEBHOOKS: value }).webhooks).toBe(false);
    expect(loadRuntime({ PAWS_HOME: home }).webhooks).toBe(false);
  });

  test("PAWS_GITHUB_REPOS names the startup repositories", () => {
    const paths = pawsPaths(tempHome());
    ensureLayout(paths);
    const set = loadRuntime({ PAWS_HOME: paths.home, PAWS_GITHUB_REPOS: "acme/a, acme/b,acme/a" });
    expect(set.repos).toEqual(["acme/a", "acme/b"]);
    expect(set.configError).toBeNull();
    const invalid = loadRuntime({ PAWS_HOME: paths.home, PAWS_GITHUB_REPOS: "acme" });
    expect(invalid.configError).toContain("PAWS_GITHUB_REPOS");
    expect(invalid.configError).toContain("acme");
    expect(loadRuntime({ PAWS_HOME: paths.home }).repos).toEqual([]);
  });

  test("unknown keys and sections fail with plain config errors", () => {
    expect(() => parseConfigToml("[merge]\nunknown = true\n")).toThrow(
      "Saved settings have an unknown key: merge.unknown",
    );
    expect(() => parseConfigToml("[unknown]\n")).toThrow(
      "Saved settings have an unknown section: unknown",
    );
    const paths = pawsPaths(tempHome());
    ensureLayout(paths);
    useMemorySettings(paths.home, "[merge]\nunknown = true\n");
    expect(loadRuntime({ PAWS_HOME: paths.home }).configError).toBe(
      "Saved settings have an unknown key: merge.unknown",
    );
  });

  test("an [update] section is an unknown section", () => {
    expect(() =>
      parseConfigToml('[agents]\nimplementer = "codex"\n\n[update]\nautomatic = false\n'),
    ).toThrow("Saved settings have an unknown section: update");
  });

  test("no saved settings default the implementer to claude", () => {
    const home = tempHome();
    const paths = pawsPaths(home);
    expect(loadSettings(paths.home).agents).toEqual({ implementer: "claude" });
  });

  test("agents.grok and agents.opencode are unknown sections", () => {
    expect(() =>
      parseConfigToml('[agents]\nimplementer = "grok"\n\n[agents.grok]\npath = "/opt/grok"\n'),
    ).toThrow("Saved settings have an unknown section: agents.grok");
    expect(() => parseConfigToml('[agents.opencode]\npath = "/opt/opencode"\n')).toThrow(
      "Saved settings have an unknown section: agents.opencode",
    );
  });

  test("saved settings with a startup or retired section fail with the unknown-section error", () => {
    for (const section of ["database", "linear", "github", "tracker", "checkout", "caps", "server"])
      expect(() => parseConfigToml(`[${section}]\nurl = "x"\n`)).toThrow(
        `Saved settings have an unknown section: ${section}`,
      );
  });
});
