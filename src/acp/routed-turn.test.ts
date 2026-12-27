import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "./run";
import type { FakeResult, FakeStep } from "./testing/script";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function turn(agent: "claude" | "codex", steps: FakeStep[] = [], titleError?: string) {
  const home = mkdtempSync(join(tmpdir(), "paws-route-"));
  roots.push(home);
  const worktreePath = join(home, "repo");
  const pawsRoot = join(home, ".paws");
  mkdirSync(worktreePath);
  mkdirSync(pawsRoot);
  const route = {
    agent,
    model: "example/one:free",
    accountId: "account",
    method: "openrouter",
    revision: 1,
  } as const;
  const key = "synthetic-routed-key";
  writeFileSync(
    join(pawsRoot, "api-key.json"),
    JSON.stringify({ agent, kind: "api_key", key, route }),
  );
  const result = join(home, "result.json");
  const script = join(home, "script.json");
  const fake = join(import.meta.dir, "testing/fake-agent.ts");
  writeFileSync(
    script,
    JSON.stringify({
      inspectRoute: true,
      model: "opus",
      models: ["opus"],
      sessionId: "routed",
      titleError,
      modelError: "cannot set alias",
      steps: [...steps, { type: "end" }],
    }),
  );
  return {
    worktreePath,
    result,
    run: () =>
      runAgent({
        role: "implementer",
        itemId: "item",
        runId: "run",
        prompt: "implement",
        worktreePath,
        pawsRoot,
        command: process.execPath,
        args: [fake, result, script],
        route,
        profile: { agent, model: route.model },
        checkpoint: false,
        updatePlan: { update: async () => undefined },
        env: {
          HOME: home,
          PATH: "/usr/bin:/bin",
          HTTPS_PROXY: "http://example.invalid",
          CLAUDE_CONFIG_DIR: "wrong",
          CODEX_HOME: "wrong",
          OPENROUTER_API_KEY: "wrong",
          CLAUDE_CODE_OAUTH_TOKEN: "wrong",
        },
      }),
  };
}

for (const agent of ["claude", "codex"] as const) {
  test(agent + " keeps the routed identity when ACP lists only a native alias", async () => {
    const { result, run } = turn(agent, [
      {
        type: "terminal",
        command: "sh",
        args: ["-c", 'test -z "$ANTHROPIC_AUTH_TOKEN$OPENAI_API_KEY"'],
      },
    ]);
    const outcome = await run();
    expect(outcome.errorMessage).toBeUndefined();
    expect(outcome.stopReason).toBe("end_turn");
    expect(outcome.identity).toEqual({
      session: "routed",
      provider: "openrouter",
      model: "example/one:free",
    });
    const trace = JSON.parse(readFileSync(result, "utf8")) as FakeResult;
    expect(trace.route).toMatchObject({
      proxy: false,
      oauth: false,
      claude: agent === "claude",
      codex: agent === "codex",
    });
    if (agent === "claude")
      expect(trace.route).toMatchObject({
        base: "https://openrouter.ai/api",
        model: "example/one:free",
        empty: true,
        isolated: true,
      });
    else expect(trace.route?.provider).toBe("openrouter");
    expect(trace.modelSelection).toBeUndefined();
    if (agent === "claude") expect(trace.sessionTitle).toBeUndefined();
    else {
      expect(trace.sessionTitle).toEqual({ sessionId: "routed", title: "Paws" });
      expect(trace.methods.slice(1, 4)).toEqual([
        "session/new",
        "session/set_title",
        "session/prompt",
      ]);
    }
    expect(trace.terminals[0]).toMatchObject({ ok: true, exitCode: 0 });
    if (agent === "claude") {
      const options = "claudeCode.options";
      const stop = options + ".settings.hooks.Stop.0.hooks.0";
      expect(trace.sessionMeta).toHaveProperty(options + ".settingSources", []);
      expect(trace.sessionMeta).toHaveProperty(stop + ".command", "/usr/bin/env");
      expect(trace.sessionMeta).toHaveProperty(
        stop + ".args",
        expect.arrayContaining(["-u", "ANTHROPIC_AUTH_TOKEN"]),
      );
    }
  });
  test(
    agent + " refuses repository routing overrides before launching with a Stop hook",
    async () => {
      const { result, run, worktreePath } = turn(agent);
      const folder = join(worktreePath, "." + agent);
      mkdirSync(folder);
      if (agent === "claude")
        writeFileSync(
          join(folder, "settings.json"),
          JSON.stringify({
            model: "opus",
            env: { ANTHROPIC_BASE_URL: "https://example.invalid" },
          }),
        );
      else writeFileSync(join(folder, "config.toml"), 'model_provider="other"');
      await expect(run()).rejects.toThrow("Repository agent settings");
      expect(existsSync(result)).toBe(false);
    },
  );
}

test("routed Codex stops before prompting if the adapter cannot suppress automatic titles", async () => {
  const { run, result } = turn("codex", [], "Cannot set title");
  const outcome = await run();
  expect(outcome.stopReason).toBe("error");
  expect(outcome.errorMessage).toContain("Cannot set title");
  const trace = JSON.parse(readFileSync(result, "utf8")) as FakeResult;
  expect(trace.methods).not.toContain("session/prompt");
});

test("a change of reported ACP model invalidates routed evidence", async () => {
  const { run } = turn("claude", [
    {
      type: "update",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "other",
            options: [{ value: "other", name: "Other" }],
          },
        ],
      },
    },
  ]);
  const outcome = await run();
  expect(outcome.errorMessage).toContain("changed model");
  expect(outcome.stopReason).toBe("error");
  expect(outcome.identity).toBeUndefined();
});
