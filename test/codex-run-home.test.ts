import { afterEach, expect, test } from "bun:test";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import {
  CLOSEOUT_STOP_TIMEOUT_SECONDS,
  installCloseoutStopHook,
  prepareAgentTurn,
} from "../src/acp/closeout-hook";
import { setJournalSink } from "../src/journal";
import {
  codexConfigWithTrustedHooks,
  codexStopCommand,
  codexStopHookTrustHash,
} from "../packages/plugin-codex/src/run-home";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const model = "example/pinned-v1.2";
const route = {
  agent: "codex",
  accountId: "account",
  provider: "acme",
  protocol: "openai-responses",
  baseUrl: "https://acme.example/v1",
  model,
  revision: 1,
} as const;
function turn() {
  const root = mkdtempSync(join(tmpdir(), "paws-codex-route-"));
  roots.push(root);
  const source = join(root, "source");
  mkdirSync(source);
  for (const entry of ["config.toml", "auth.json", "hooks.json", "sessions", "skills"])
    writeFileSync(join(source, entry), "unexpected native state");
  return {
    runDirectory: join(root, "run"),
    turnHome: join(root, "overlay"),
    sourceEnv: { CODEX_HOME: source, OPENAI_API_KEY: "fixture-key" },
    route,
  };
}

test.each([false, true])(
  "Codex isolates the pinned model and provider with Stop %s",
  async (stop) => {
    const input = turn();
    const installed = stop
      ? await installCloseoutStopHook({
          ...input,
          agent: "codex",
          socketPath: join(input.runDirectory, "ask.sock"),
        })
      : undefined;
    const env = installed?.env ?? (await prepareAgentTurn({ ...input, agent: "codex" })).env;
    const home = input.turnHome;
    expect(env).toEqual({ CODEX_HOME: home, MODEL_PROVIDER: "paws" });
    expect(readdirSync(home).sort()).toEqual(
      stop ? ["config.toml", "hooks.json"] : ["config.toml"],
    );
    const path = join(home, "config.toml");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const content = readFileSync(path, "utf8");
    expect(content).not.toContain("fixture-key");
    const config = parse(content);
    expect(config).toMatchObject({
      model,
      review_model: model,
      model_provider: "paws",
      agents: { default_subagent_model: model },
      memories: { extract_model: model, consolidation_model: model, generate_memories: false },
      features: {
        multi_agent: false,
        multi_agent_v2: false,
        memories: false,
        api_key_model_discovery: false,
      },
      shell_environment_policy: { filters: { OPENAI_API_KEY: "exclude" } },
    });
    expect(config.model_providers).toEqual({
      paws: {
        name: "acme",
        base_url: "https://acme.example/v1",
        env_key: "OPENAI_API_KEY",
        wire_api: "responses",
      },
    });
    if (stop) {
      const hooksPath = join(home, "hooks.json");
      const hooks = JSON.parse(readFileSync(hooksPath, "utf8")).hooks;
      expect(Object.keys(hooks)).toEqual(["Stop"]);
      const command = hooks.Stop[0].hooks[0].command;
      expect(command).toStartWith("unset OPENAI_API_KEY && exec ");
      expect(command).toContain("--no-env-file");
      expect(command).toContain(installed!.scriptPath);
      expect(config.hooks).toEqual({
        state: {
          [hooksPath + ":stop:0:0"]: {
            enabled: true,
            trusted_hash: codexStopHookTrustHash(command, CLOSEOUT_STOP_TIMEOUT_SECONDS),
          },
        },
      });
    }
  },
);

test("Codex never reuses a home with a prior login or accepts a malformed route", async () => {
  const input = turn();
  await expect(
    prepareAgentTurn({ ...input, agent: "codex", turnHome: input.sourceEnv.CODEX_HOME }),
  ).rejects.toThrow();
  for (const change of [
    { model: "" },
    { model: "vendor/model\n[profile]" },
    { baseUrl: "http://acme.example/v1" },
    { baseUrl: "https://someone@acme.example/v1" },
    { protocol: "openai-chat" },
    { agent: "claude" },
    { provider: "Acme" },
  ] as const)
    await expect(
      prepareAgentTurn({ ...input, agent: "codex", route: { ...route, ...change } }),
    ).rejects.toThrow();
});

function temp() {
  const root = mkdtempSync(join(tmpdir(), "paws-codex-home-"));
  roots.push(root);
  return root;
}

test("codex stop trust hash matches the 0.159.3 command fingerprint", () => {
  expect(codexStopHookTrustHash("/tmp/tmp.jNUmUbOf7c/stop-hook", 30)).toBe(
    "sha256:27857bd86af697f8f80138f6067bb060ed077bd92458046d9981925feb488f1f",
  );
  expect(codexStopHookTrustHash("/tmp/tmp.jNUmUbOf7c/stop-hook", 31)).not.toBe(
    "sha256:27857bd86af697f8f80138f6067bb060ed077bd92458046d9981925feb488f1f",
  );
});

test("codex overlay config forces hooks on and records only the stop hook trust", () => {
  const key = "/tmp/run/codex-home/hooks.json:stop:0:0";
  const hash = "sha256:abc";
  const config = (source: string) => codexConfigWithTrustedHooks(source, [{ key, hash }]);
  const patched = config('model = "gpt"\n[features]\nhooks = false\n\n[sandbox]\nhooks = false\n');
  expect(patched).toContain('model = "gpt"');
  expect(patched).toContain("hooks = true");
  expect(patched).toContain("[sandbox]\nhooks = false");
  expect(patched).toContain(`[hooks.state."${key}"]`);
  expect(patched).toContain(`trusted_hash = "${hash}"`);
  expect(patched).toContain("enabled = true");
  expect(config("features.hooks = false\n")).toContain("features.hooks = true");
  expect(config('features = { sandbox = "workspace-write" }\n')).toContain(
    'features = { sandbox = "workspace-write", hooks = true }',
  );
  expect(config("features = { hooks = false }\n")).toContain("features = { hooks = true }");
  expect(config("")).toContain("[features]\nhooks = true");
});

test("codex home overlay keeps login links and does not edit the source home", async () => {
  const root = temp();
  const source = join(root, "source-codex");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "auth.json"), '{"token":"keep"}\n');
  writeFileSync(
    join(source, "config.toml"),
    '[features]\nhooks = false\nmodel_provider = "openai"\n',
  );
  const runDirectory = join(root, "run");
  const installed = await installCloseoutStopHook({
    agent: "codex",
    runDirectory,
    socketPath: join(runDirectory, "ask-team.sock"),
    sourceEnv: { CODEX_HOME: source },
  });
  const overlay = installed?.env.CODEX_HOME ?? "";
  expect(overlay).toBe(join(runDirectory, "codex-home"));
  expect(lstatSync(join(overlay, "auth.json")).isSymbolicLink()).toBe(true);
  expect(readlinkSync(join(overlay, "auth.json"))).toBe(join(source, "auth.json"));
  expect(readFileSync(join(source, "config.toml"), "utf8")).toContain("hooks = false");
  const config = readFileSync(join(overlay, "config.toml"), "utf8");
  expect(config).toContain("hooks = true");
  expect(config).toContain('model_provider = "openai"');
  const command = codexStopCommand(process.execPath, installed?.scriptPath ?? "");
  expect(command).toBe(`'${process.execPath}' '${join(runDirectory, "closeout-stop.ts")}'`);
  const hash = codexStopHookTrustHash(command, CLOSEOUT_STOP_TIMEOUT_SECONDS);
  expect(config).toContain(`trusted_hash = "${hash}"`);
  expect(config).toContain(`[hooks.state."${join(overlay, "hooks.json")}:stop:0:0"]`);
  const hooks = JSON.parse(readFileSync(join(overlay, "hooks.json"), "utf8")) as {
    hooks: { Stop: Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }> };
  };
  expect(hooks.hooks.Stop[0]?.hooks[0]).toEqual({
    type: "command",
    command,
    timeout: CLOSEOUT_STOP_TIMEOUT_SECONDS,
  });
  expect(readFileSync(join(source, "auth.json"), "utf8")).toBe('{"token":"keep"}\n');
});

test("a later turn keeps a file Codex wrote over a linked entry in the run's home", async () => {
  const root = temp();
  const source = join(root, "source-codex");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "turn_metadata_1.sqlite"), "shared");
  const runDirectory = join(root, "run");
  const install = async () =>
    (await prepareAgentTurn({ agent: "codex", runDirectory, sourceEnv: { CODEX_HOME: source } }))
      .env;
  const overlay = (await install()).CODEX_HOME ?? "";
  const entry = join(overlay, "turn_metadata_1.sqlite");
  rmSync(entry);
  writeFileSync(entry, "this run");
  await install();
  expect(lstatSync(entry).isSymbolicLink()).toBe(false);
  expect(readFileSync(entry, "utf8")).toBe("this run");
  expect(readFileSync(join(source, "turn_metadata_1.sqlite"), "utf8")).toBe("shared");
});

test("overlay propagates unexpected source errors without logging them twice", async () => {
  const root = temp();
  const source = join(root, "source");
  const skills = join(root, "skills");
  mkdirSync(join(skills, ".codex/skills"), { recursive: true });
  writeFileSync(source, "not a directory");
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    await expect(
      prepareAgentTurn({
        agent: "codex",
        runDirectory: join(root, "run"),
        sourceEnv: { CODEX_HOME: source },
        skills,
      }),
    ).rejects.toThrow();
    expect(lines).toEqual([]);
  } finally {
    restore();
  }
});

test.each([linkSync, symlinkSync])(
  "a recovered hook file never overwrites its previous target (%p)",
  async (link) => {
    const root = temp();
    const overlay = join(root, "codex");
    mkdirSync(overlay);
    const sentinel = join(root, "sentinel");
    writeFileSync(sentinel, "original");
    link(sentinel, join(overlay, "hooks.json"));
    await installCloseoutStopHook({
      agent: "codex",
      turnHome: overlay,
      runDirectory: join(root, "run"),
      socketPath: join(root, "ask.sock"),
      sourceEnv: { HOME: root },
    });
    expect(readFileSync(sentinel, "utf8")).toBe("original");
    expect(lstatSync(join(overlay, "hooks.json")).nlink).toBe(1);
  },
);
