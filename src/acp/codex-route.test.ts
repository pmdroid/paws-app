import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import {
  CLOSEOUT_STOP_TIMEOUT_SECONDS,
  codexStopHookTrustHash,
  installCloseoutStopHook,
  installCodexRunHome,
} from "./closeout-hook";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const model = "example/pinned-v1.2:free";
function turn() {
  const root = mkdtempSync(join(tmpdir(), "paws-codex-route-"));
  roots.push(root);
  const source = join(root, "source");
  mkdirSync(source);
  for (const entry of ["config.toml", "auth.json", "hooks.json", "sessions", "skills"])
    writeFileSync(join(source, entry), "unexpected native state");
  return {
    runDirectory: join(root, "run"),
    codexTurnHome: join(root, "overlay"),
    sourceEnv: { CODEX_HOME: source, OPENAI_API_KEY: "fixture-key" },
    openRouterModel: model,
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
    const env = installed?.env ?? (await installCodexRunHome(input));
    const home = input.codexTurnHome;
    expect(env).toEqual({ CODEX_HOME: home, MODEL_PROVIDER: "openrouter" });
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
      model_provider: "openrouter",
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
      openrouter: {
        name: "OpenRouter",
        base_url: "https://openrouter.ai/api/v1",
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

test("Codex never reuses a home with a prior login or accepts a malformed pin", async () => {
  const input = turn();
  await expect(
    installCodexRunHome({ ...input, codexTurnHome: input.sourceEnv.CODEX_HOME }),
  ).rejects.toThrow();
  for (const openRouterModel of [
    "",
    "vendor/model",
    "vendor/../other:free",
    "vendor/model:free\n[profile]",
  ])
    await expect(installCodexRunHome({ ...input, openRouterModel })).rejects.toThrow();
});
