import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceRoute } from "../runner-protocol";
import { runAgent } from "./run";
import type { RunAgentOptions } from "./types";
import type { FakeResult, FakeStep } from "./testing/script";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function turn(
  agent: InferenceRoute["agent"],
  steps: FakeStep[] = [],
  given: {
    titleError?: string;
    route?: Partial<InferenceRoute>;
    options?: Partial<RunAgentOptions>;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "paws-route-"));
  roots.push(home);
  const worktreePath = join(home, "repo");
  const pawsRoot = join(home, ".paws");
  mkdirSync(worktreePath);
  mkdirSync(pawsRoot);
  const route: InferenceRoute = {
    agent,
    model: "example/one",
    accountId: "account",
    provider: "acme",
    protocol: agent === "claude" ? "anthropic-messages" : "openai-responses",
    baseUrl: "https://acme.example/api",
    revision: 1,
    ...given.route,
  };
  const key = "synthetic-routed-key";
  writeFileSync(
    join(pawsRoot, "api-key.json"),
    JSON.stringify({ agent, kind: "api_key", key, provider: route.provider }),
  );
  const result = join(home, "result.json");
  const script = join(home, "script.json");
  const fake = join(import.meta.dir, "testing/fake-agent.ts");
  writeFileSync(
    script,
    JSON.stringify({
      inspectRoute: true,
      model: "opus",
      models: agent === "opencode" ? ["opus", `paws/${route.model}`] : ["opus"],
      sessionId: "routed",
      titleError: given.titleError,
      ...(agent === "opencode" ? {} : { modelError: "cannot set alias" }),
      steps: [...steps, { type: "end" }],
    }),
  );
  return {
    home,
    key,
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
          PAWS_INFERENCE_API_KEY: "wrong",
          CLAUDE_CODE_OAUTH_TOKEN: "wrong",
        },
        ...given.options,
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
      provider: "acme",
      model: "example/one",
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
        base: "https://acme.example/api",
        model: "example/one",
        empty: true,
        isolated: true,
      });
    else expect(trace.route?.provider).toBe("paws");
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
  const { run, result } = turn("codex", [], { titleError: "Cannot set title" });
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

function provider() {
  const folder = mkdtempSync(join(tmpdir(), "paws-provider-"));
  roots.push(folder);
  const [cert, key] = [join(folder, "cert.pem"), join(folder, "key.pem")];
  const made = Bun.spawnSync(
    [
      ...["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"],
      ...["-nodes", "-subj", "/CN=localhost", "-keyout", key, "-out", cert],
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  const requests: { path: string; key: string | null; body: unknown }[] = [];
  const server = Bun.serve({
    port: 0,
    tls: { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") },
    async fetch(request) {
      requests.push({
        path: new URL(request.url).pathname,
        key: request.headers.get("x-api-key") ?? request.headers.get("authorization"),
        body: await request.json(),
      });
      return Response.json({});
    },
  });
  return {
    requests,
    baseUrl: `https://localhost:${server.port}/gateway`,
    [Symbol.asyncDispose]: () => server.stop(true),
  };
}

function filesUnder(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

test.each([
  ["claude", "anthropic-messages", "/gateway/v1/messages"],
  ["codex", "openai-responses", "/gateway/responses"],
  ["opencode", "anthropic-messages", "/gateway/v1/messages"],
  ["opencode", "openai-responses", "/gateway/responses"],
  ["opencode", "openai-chat", "/gateway/chat/completions"],
] as const)(
  "%s sends its key to a provider no runner knows, as %s",
  async (agent, protocol, path) => {
    await using acme = provider();
    const { home, key, result, run } = turn(
      agent,
      [{ type: "inference" }, { type: "terminal", command: "env" }],
      { route: { protocol, baseUrl: acme.baseUrl } },
    );
    const outcome = await run();
    expect(outcome.errorMessage).toBeUndefined();
    expect(outcome.identity).toEqual({
      session: "routed",
      provider: "acme",
      model: "example/one",
    });
    // Why: OpenCode sends an Anthropic key the way Anthropic's own API takes it, and Claude sends a token.
    const sent = agent === "opencode" && protocol === "anthropic-messages" ? key : `Bearer ${key}`;
    expect(acme.requests).toEqual([{ path, key: sent, body: { model: "example/one" } }]);
    const trace = JSON.parse(readFileSync(result, "utf8")) as FakeResult;
    expect(trace.inference).toBe(200);
    expect(trace.terminals[0]).toMatchObject({ ok: true, exitCode: 0 });
    expect(trace.terminals[0]!.output).toContain("PATH=");
    expect(JSON.stringify(outcome)).not.toContain(key);
    expect(filesUnder(home).filter((file) => readFileSync(file, "utf8").includes(key))).toEqual([
      join(home, ".paws/api-key.json"),
    ]);
  },
);

test("OpenCode gives its commands no key and reads no repository settings", async () => {
  const { home, key, result, run, worktreePath } = turn("opencode", [], {
    options: { role: "reviewer", resume: { sessionId: "routed", replayPrompt: "again" } },
  });
  for (const name of ["AGENTS.md", "CLAUDE.md"]) writeFileSync(join(worktreePath, name), name);
  const outcome = await run();
  expect(outcome.errorMessage).toBeUndefined();
  const trace = JSON.parse(readFileSync(result, "utf8")) as FakeResult;
  // Why: OpenCode's own commands inherit everything in its environment.
  expect(JSON.stringify(trace.env)).not.toContain(key);
  expect(trace.env!.names).not.toContain("PAWS_INFERENCE_API_KEY");
  expect(trace.env!.names).toContain("OPENCODE_DISABLE_PROJECT_CONFIG");
  expect(trace.env!.names).toContain("OPENCODE_DISABLE_MODELS_FETCH");
  expect(JSON.parse(trace.env!.openCodeConfig!)).toEqual({
    model: "paws/example/one",
    // Why: OpenCode finds no instructions by itself while the repository's settings are off.
    instructions: [join(worktreePath, "AGENTS.md")],
    providers: {
      paws: {
        package: "@opencode/ai/providers/openai/responses",
        name: "acme",
        settings: {
          baseURL: "https://acme.example/api",
          apiKey: expect.stringMatching(/^\{file:.+\/\.paws\/inference-.+\/key\}$/),
        },
        models: { "example/one": {} },
      },
    },
  });
  expect(trace.modelSelection).toMatchObject({ value: "paws/example/one" });
  expect(readdirSync(join(home, ".paws")).filter((name) => name.startsWith("inference"))).toEqual(
    [],
  );
});

test.each([
  { baseUrl: "http://acme.example/api" },
  { baseUrl: "https://someone@acme.example/api" },
  { agent: "codex" },
  { protocol: "openai-chat" },
] as const)("a route with %j is refused before the agent starts", async (change) => {
  const { result, run } = turn("claude", [], { route: change });
  await expect(run()).rejects.toThrow();
  expect(existsSync(result)).toBe(false);
});

test("a route for another model is refused before the agent starts", async () => {
  const { result, run } = turn("claude", [], {
    options: { profile: { agent: "claude", model: "example/two" } },
  });
  await expect(run()).rejects.toThrow("can't use a provider key");
  expect(existsSync(result)).toBe(false);
});

for (const agent of ["claude", "codex", "opencode"] as const)
  test(agent + " asks for a new key when the provider refuses the key", async () => {
    const { run } = turn(agent, [{ type: "auth_error" }]);
    const outcome = await run();
    expect(outcome.authRequired).toBe(true);
    expect(outcome.errorMessage).toBe(
      "The provider refused the API key. Save a new key under Settings › Agent accounts, then retry.",
    );
  });

test("a refused key of the agent's own maker asks for a new key, and a sign-in asks to sign in", async () => {
  const options = { route: undefined, profile: { agent: "claude", model: null } } as const;
  const keyed = turn("claude", [{ type: "auth_error" }], { options });
  const file = join(keyed.home, ".paws/api-key.json");
  writeFileSync(file, JSON.stringify({ agent: "claude", kind: "api_key", key: keyed.key }));
  expect((await keyed.run()).errorMessage).toStartWith("The provider refused the API key.");

  const signedIn = turn("claude", [{ type: "auth_error" }], { options });
  rmSync(join(signedIn.home, ".paws/api-key.json"));
  const outcome = await signedIn.run();
  expect(outcome.authRequired).toBe(true);
  expect(outcome.errorMessage).toContain("Sign the agent account in");
});
