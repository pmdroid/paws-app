import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceRoute } from "../runner-protocol";
import { accountAgentEnv, accountSecretValues, minimalAgentEnv } from "./env";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const route: InferenceRoute = {
  agent: "claude",
  accountId: "account-a",
  revision: 4,
  model: "example/one:free",
  provider: "acme",
  protocol: "anthropic-messages",
  baseUrl: "https://acme.example/api",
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
  const home = account({ kind: "api_key", agent: route.agent, key, provider: route.provider });
  const env = accountAgentEnv(route.agent, home, route);
  expect(env).toEqual({
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_BASE_URL: route.baseUrl,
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
    const expected = {
      ...route,
      agent,
      protocol: agent === "claude" ? "anthropic-messages" : "openai-responses",
    } as const;
    const saved = { kind: "api_key", agent, key, provider: expected.provider };
    const home = account(saved);
    if (agent === "codex")
      expect(accountAgentEnv(agent, home, expected)).toEqual({ OPENAI_API_KEY: key });
    expect(() => accountAgentEnv(agent, home)).toThrow("is unreadable");
    expect(() => accountAgentEnv("opencode", home, expected)).toThrow("is unreadable");
    for (const invalid of [
      undefined,
      { ...saved, provider: undefined },
      { ...saved, provider: "other" },
      { ...saved, key: "" },
      { ...saved, kind: "other" },
      { ...saved, agent: "other" },
    ]) {
      const other = account(invalid);
      expect(() => accountAgentEnv(agent, other, expected)).toThrow("is unreadable");
    }
    for (const change of [
      { baseUrl: "http://acme.example/api" },
      { baseUrl: "https://someone@acme.example/api" },
      { baseUrl: "https://acme.example/api?to=other" },
      { protocol: "openai-chat" },
      { model: "" },
    ] as const) {
      expect(() => accountAgentEnv(agent, home, { ...expected, ...change })).toThrow(
        "is unreadable",
      );
    }
  },
);

test("account redaction keeps all native credential variables", () => {
  expect(
    accountSecretValues({
      ANTHROPIC_API_KEY: "native",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
      OPENAI_API_KEY: "codex",
      PAWS_INFERENCE_API_KEY: "opencode",
    }).sort(),
  ).toEqual(["codex", "native", "oauth", "opencode"]);
});
