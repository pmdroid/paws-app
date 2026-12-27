import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenRouterRoute } from "../runner-protocol";
import { accountAgentEnv, accountSecretValues, minimalAgentEnv } from "./env";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const route: OpenRouterRoute = {
  agent: "claude",
  accountId: "account-a",
  revision: 4,
  model: "example/one:free",
  method: "openrouter",
};
const key = "synthetic-owner-key";

function account(credential?: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), "paws-routed-account-"));
  roots.push(home);
  mkdirSync(join(home, ".claude"));
  writeFileSync(
    join(home, ".claude/paws-oauth.json"),
    JSON.stringify({ kind: "oauth_token", token: "sk-ant-oat01-fixture" }),
  );
  if (credential) {
    mkdirSync(join(home, ".paws"));
    writeFileSync(join(home, ".paws/api-key.json"), JSON.stringify(credential));
  }
  return home;
}

test("a matching Claude route pins every model and exposes only its gateway bearer", () => {
  const home = account({ kind: "api_key", agent: route.agent, key, route });
  const env = accountAgentEnv(route.agent, home, route);
  expect(env).toEqual({
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
    ANTHROPIC_MODEL: route.model,
    ANTHROPIC_DEFAULT_MODEL: route.model,
    ANTHROPIC_DEFAULT_FABLE_MODEL: route.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: route.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: route.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: route.model,
    CLAUDE_CODE_SUBAGENT_MODEL: route.model,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
  });
  expect(accountSecretValues(env)).toEqual([key]);
  expect(minimalAgentEnv(env)).toEqual({});
});

test.each(["claude", "codex"] as const)(
  "%s refuses native fallback and changed route identity",
  (agent) => {
    const expected = { ...route, agent };
    const saved = { kind: "api_key", agent, key, route: expected };
    const home = account(saved);
    if (agent === "codex")
      expect(accountAgentEnv(agent, home, expected)).toEqual({ OPENAI_API_KEY: key });
    expect(() => accountAgentEnv(agent, home)).toThrow("is unreadable");
    expect(() => accountAgentEnv("opencode", home, expected)).toThrow("is unreadable");
    for (const mismatch of [
      { accountId: "account-b" },
      { agent: agent === "claude" ? "codex" : "claude" },
      { revision: 3 },
      { model: "example/two:free" },
      { method: "api-key" },
      { baseUrl: "https://example.invalid" },
    ]) {
      const changed = account({ ...saved, route: { ...expected, ...mismatch } });
      expect(() => accountAgentEnv(agent, changed, expected)).toThrow("is unreadable");
    }
    for (const invalid of [
      undefined,
      { ...saved, route: undefined },
      { ...saved, key: "" },
      { ...saved, kind: "other" },
      { ...saved, agent: "other" },
    ]) {
      const other = account(invalid);
      expect(() => accountAgentEnv(agent, other, expected)).toThrow("is unreadable");
    }
    const paid = { ...expected, model: "example/paid" };
    const wrong = account({ ...saved, route: paid });
    expect(() => accountAgentEnv(agent, wrong, paid)).toThrow("is unreadable");
  },
);

test("account redaction keeps all native credential variables", () => {
  expect(
    accountSecretValues({
      ANTHROPIC_API_KEY: "native",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
      OPENAI_API_KEY: "codex",
      OPENROUTER_API_KEY: "opencode",
    }).sort(),
  ).toEqual(["codex", "native", "oauth", "opencode"]);
});
