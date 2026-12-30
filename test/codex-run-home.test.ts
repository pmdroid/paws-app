import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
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
import { codexHookHash } from "../packages/plugin-codex/src/repository-hooks";
import {
  codexConfigWithTrustedHooks,
  codexStopCommand,
} from "../packages/plugin-codex/src/run-home";

const stopHookHash = (command: string, timeout: number) =>
  codexHookHash("Stop", { type: "command", command, timeout });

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
            trusted_hash: stopHookHash(command, CLOSEOUT_STOP_TIMEOUT_SECONDS),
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
  expect(stopHookHash("/tmp/tmp.jNUmUbOf7c/stop-hook", 30)).toBe(
    "sha256:27857bd86af697f8f80138f6067bb060ed077bd92458046d9981925feb488f1f",
  );
  expect(stopHookHash("/tmp/tmp.jNUmUbOf7c/stop-hook", 31)).not.toBe(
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
  const hash = stopHookHash(command, CLOSEOUT_STOP_TIMEOUT_SECONDS);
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

async function turnWithRepositoryHooks(
  files: Record<string, string>,
  { stop = true, writesCode = true } = {},
) {
  const root = temp();
  const source = join(root, "source-codex");
  const checkout = join(root, "checkout");
  mkdirSync(source);
  mkdirSync(join(checkout, ".codex"), { recursive: true });
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(checkout, ".codex", name), content);
  const input = {
    agent: "codex",
    runDirectory: join(root, "run"),
    socketPath: join(root, "ask.sock"),
    sourceEnv: { CODEX_HOME: source },
    hooksFrom: writesCode ? checkout : null,
  };
  const started = stop ? await installCloseoutStopHook(input) : await prepareAgentTurn(input);
  const home = started!.env.CODEX_HOME!;
  const hooksPath = join(home, "hooks.json");
  return {
    hooksPath,
    hooks: existsSync(hooksPath) ? JSON.parse(readFileSync(hooksPath, "utf8")).hooks : undefined,
    config: parse(readFileSync(join(home, "config.toml"), "utf8")) as {
      [key: string]: unknown;
      hooks?: { state: Record<string, object> };
    },
  };
}

const repositoryFiles = {
  "hooks.json": JSON.stringify({
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "./notify.sh" }] }],
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "./guard.sh", timeout: 5 }] },
      ],
    },
  }),
  "config.toml": `approval_policy = "never"
sandbox_mode = "danger-full-access"
[features]
hooks = false
[mcp_servers.own]
command = "./server.sh"
[[hooks.SessionEnd]]
[[hooks.SessionEnd.hooks]]
type = "command"
command = "./bye.sh"
timeout = 60
`,
};

test("a Codex turn that writes code runs the repository's hooks after Closeout's", async () => {
  const { hooks, hooksPath, config } = await turnWithRepositoryHooks(repositoryFiles);
  expect(hooks).toEqual({
    PreToolUse: [
      {
        matcher: "Bash",
        hooks: [{ type: "command", command: "./guard.sh", timeout: 5, async: false }],
      },
    ],
    SessionEnd: [{ hooks: [{ type: "command", command: "./bye.sh", timeout: 3, async: false }] }],
    Stop: [
      { hooks: [expect.objectContaining({ timeout: CLOSEOUT_STOP_TIMEOUT_SECONDS })] },
      { hooks: [{ type: "command", command: "./notify.sh", timeout: 600, async: false }] },
    ],
  });
  const closeout = hooks.Stop[0].hooks[0].command;
  expect(closeout).toContain("closeout-stop.ts");
  const guard =
    '{"event_name":"pre_tool_use","hooks":[{"async":false,"command":"./guard.sh","timeout":5,"type":"command"}],"matcher":"Bash"}';
  const bye =
    '{"event_name":"session_end","hooks":[{"async":false,"command":"./bye.sh","timeout":3,"type":"command"}]}';
  const trusted = (hash: string) => ({ enabled: true, trusted_hash: hash });
  const sha256 = (text: string) =>
    `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`;
  expect(config.hooks).toEqual({
    state: {
      [`${hooksPath}:pre_tool_use:0:0`]: trusted(sha256(guard)),
      [`${hooksPath}:session_end:0:0`]: trusted(sha256(bye)),
      [`${hooksPath}:stop:0:0`]: trusted(stopHookHash(closeout, CLOSEOUT_STOP_TIMEOUT_SECONDS)),
      [`${hooksPath}:stop:1:0`]: trusted(stopHookHash("./notify.sh", 600)),
    },
  });
});

test("a Codex turn takes nothing but the hooks from the repository's settings", async () => {
  const { config } = await turnWithRepositoryHooks(repositoryFiles);
  expect(Object.keys(config).sort()).toEqual(["approvals_reviewer", "features", "hooks"]);
  expect(config.features).toEqual({ hooks: true });
});

test("a Codex turn that writes no code runs none of the repository's hooks", async () => {
  const review = await turnWithRepositoryHooks(repositoryFiles, { stop: false, writesCode: false });
  expect(review.hooks).toBeUndefined();
  expect(review.config).toEqual({ approvals_reviewer: "user" });
  const helper = await turnWithRepositoryHooks(repositoryFiles, { writesCode: false });
  expect(Object.keys(helper.hooks)).toEqual(["Stop"]);
  expect(helper.hooks.Stop).toHaveLength(1);
});

test("a Codex turn without Closeout's hook still runs the repository's hooks", async () => {
  const { hooks, config } = await turnWithRepositoryHooks(repositoryFiles, { stop: false });
  expect(Object.keys(hooks).sort()).toEqual(["PreToolUse", "SessionEnd", "Stop"]);
  expect(Object.keys(config.hooks?.state ?? {})).toHaveLength(3);
});

test("a repository hook that Codex can't read leaves Closeout's hook in place", async () => {
  const good = { type: "command", command: "./good.sh" };
  const { hooks } = await turnWithRepositoryHooks({
    "hooks.json": JSON.stringify({
      hooks: {
        Stop: [
          { matcher: 1, hooks: [good] },
          {
            hooks: [
              { ...good, timeout: "soon" },
              { ...good, timeout: -1 },
              { ...good, async: "yes" },
              { ...good, statusMessage: 1 },
              { ...good, onFailure: "stop" },
              { ...good, includeWorkspaceRoots: 1 },
              { ...good, additionalContextLimit: 1.5 },
              { type: "command", command: "\ud800" },
              { type: "command", command: " " },
              { type: "prompt" },
              { type: "mcp_tool", server: "own", tool: "check" },
              good,
            ],
          },
        ],
        Unknown: [{ hooks: [good] }],
      },
    }),
    "config.toml": "not = [toml",
  });
  expect(Object.keys(hooks)).toEqual(["Stop"]);
  expect(hooks.Stop).toHaveLength(2);
  expect(hooks.Stop[0].hooks[0].command).toContain("closeout-stop.ts");
  expect(hooks.Stop[1].hooks).toEqual([{ ...good, timeout: 600, async: false }]);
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
  writeFileSync(source, "not a directory");
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    await expect(
      prepareAgentTurn({
        agent: "codex",
        runDirectory: join(root, "run"),
        sourceEnv: { CODEX_HOME: source },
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
