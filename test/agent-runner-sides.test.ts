import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountAgentEnv, agentAccessProfile } from "../src/acp";
import { openRunnerAccountHome, runnerAgentCredentials } from "../src/runner-execution";
import { accessCredentialExpiry } from "../src/plugins";
import { RUNNER_ACCOUNT, codexSignIn } from "./runner-account-home";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function directory() {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-side-"));
  roots.push(root);
  return root;
}
const file = (path: string, value: unknown) => ({
  path,
  data: Buffer.from(JSON.stringify(value)).toString("base64"),
});

test("each agent keeps its own arguments, variables and folders", () => {
  const access = (agent: string) => {
    const { args, keyVariable, setupToken, credentials, folders, sessions } =
      agentAccessProfile(agent) ?? {};
    const oauthVariable = setupToken?.variable ?? null;
    return { args, keyVariable, oauthVariable, credentials, folders, sessions };
  };
  expect(access("claude")).toEqual({
    args: [],
    keyVariable: "ANTHROPIC_API_KEY",
    oauthVariable: "CLAUDE_CODE_OAUTH_TOKEN",
    credentials: [".claude/.credentials.json"],
    folders: [".claude"],
    sessions: ".claude/projects",
  });
  expect(access("codex")).toEqual({
    args: [],
    keyVariable: "OPENAI_API_KEY",
    oauthVariable: null,
    credentials: [".codex/auth.json"],
    folders: [".codex"],
    sessions: ".codex/sessions",
  });
  expect(access("opencode")).toEqual({
    args: ["acp"],
    keyVariable: "PAWS_INFERENCE_API_KEY",
    oauthVariable: null,
    credentials: [
      ".paws/opencode-google-ai-plan.json",
      ".paws/opencode-credential.json",
      ".local/share/opencode/auth.json",
    ],
    folders: [".local/share/opencode", ".config/opencode"],
    sessions: null,
  });
  expect(agentAccessProfile("grok-build")).toBeUndefined();
});

const key = (agent: string) =>
  file(".paws/api-key.json", { kind: "api_key", agent, key: "sk-own" });
const claudeStored = file(".claude/.credentials.json", {
  claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: 4_102_444_800_000, scopes: [] },
});
const codexStored = {
  path: ".codex/auth.json",
  data: Buffer.from(codexSignIn(1_800_000_000)).toString("base64"),
};

test.each([
  ["claude", [".claude/.credentials.json"], [claudeStored]],
  ["claude", [".paws/api-key.json"], [key("claude")]],
  ["codex", [".codex/auth.json"], [codexStored]],
  ["codex", [".paws/api-key.json"], [key("codex")]],
  ["opencode", [".paws/api-key.json"], [key("opencode")]],
] as const)("%s signs in with %j and signs out again", (agent, paths, files) => {
  const home = directory();
  const store = runnerAgentCredentials(home);
  store.write(RUNNER_ACCOUNT, agent, [...files]);
  const account = openRunnerAccountHome(home, RUNNER_ACCOUNT, agent, { folders: false });
  for (const path of paths) expect(existsSync(join(account, path))).toBe(true);
  store.remove(RUNNER_ACCOUNT, agent);
  for (const path of paths) expect(existsSync(join(account, path))).toBe(false);
});

test("an agent refuses the login file of another one", () => {
  const store = runnerAgentCredentials(directory());
  for (const [agent, written] of [
    ["claude", codexStored],
    ["codex", claudeStored],
    ["opencode", claudeStored],
  ] as const)
    expect(() => store.write(RUNNER_ACCOUNT, agent, [written])).toThrow();
});

test("a routed turn gives Claude the variables it knows", () => {
  const home = directory();
  mkdirSync(join(home, ".paws"));
  const route = {
    accountId: RUNNER_ACCOUNT.accountId,
    provider: "example",
    protocol: "anthropic-messages",
    baseUrl: "https://inference.example/v1",
    model: "example/model",
    agent: "claude",
    revision: 1,
  } as const;
  writeFileSync(
    join(home, ".paws/api-key.json"),
    JSON.stringify({ kind: "api_key", agent: "claude", provider: "example", key: "sk-route" }),
  );
  const model = "example/model";
  expect(accountAgentEnv("claude", home, route)).toEqual({
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "sk-route",
    ANTHROPIC_BASE_URL: route.baseUrl,
    ANTHROPIC_DEFAULT_FABLE_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_DEFAULT_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
  });
});

test("a sign-in that nobody can renew for the runner has an end", () => {
  const jwt = (exp: number) =>
    ["e30", Buffer.from(JSON.stringify({ exp })).toString("base64url"), "s"].join(".");
  const at = 1_800_000_000;
  expect(accessCredentialExpiry([key("claude")])).toBeNull();
  expect(accessCredentialExpiry([claudeStored])).toBe(4_102_444_800_000);
  expect(
    accessCredentialExpiry([
      file(".claude/.credentials.json", {
        claudeAiOauth: { accessToken: "a", refreshToken: null, expiresAt: at * 1000, scopes: [] },
      }),
    ]),
  ).toBe(at * 1000);
  expect(
    accessCredentialExpiry([
      file(".local/share/opencode/auth.json", {
        a: { type: "oauth", access: "a", refresh: "r", expires: at * 1000 + 5 },
        b: { type: "oauth", access: "b", refresh: "r", expires: at * 1000 },
        c: { type: "api", key: "k" },
      }),
    ]),
  ).toBe(at * 1000);
  const own = (refresh: string) =>
    file(".paws/opencode-credential.json", { type: "oauth", refresh, expires: at });
  expect(accessCredentialExpiry([own("r")])).toBeNull();
  expect(accessCredentialExpiry([own("")])).toBe(at);
  expect(accessCredentialExpiry([codexStored])).toBeNull();
  expect(
    accessCredentialExpiry([
      file(".codex/auth.json", { tokens: { access_token: jwt(at), refresh_token: "" } }),
    ]),
  ).toBe(at * 1000);
});
