import {
  createClaudeProvider,
  createCodexProvider,
  createGoogleAiPlanProvider,
  createOpencodeProvider,
} from "./plugin-sources";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agents } from "../deploy/linux/agents.json";
import { agentAccessProfile } from "../src/acp";
import { runnerAccessFiles } from "../src/agent-auth";
import { fakeCodexOAuth, fakeGoogleOAuth, fakeOpencodeConsole } from "../src/agent-auth/fake";
import { startInstalledPlugins } from "../src/plugin-packages";
import { agentSignIn, type AgentProvider } from "../src/plugins";
import { RunnerPluginAgentTargetSchema } from "../src/runner-protocol";
import { runAgentProviderContract } from "./agent-provider-contract";
import { installPackagedPlugin, packagedPlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";

type Package<Options extends unknown[]> = {
  default: (host?: unknown, ...options: Options) => AgentProvider;
};
const codex = async () =>
  ((await packagedPlugin("codex")) as Package<Parameters<typeof createCodexProvider>>).default;
const claude = async () =>
  ((await packagedPlugin("claude")) as Package<Parameters<typeof createClaudeProvider>>).default;
type OpencodePackage = Package<Parameters<typeof createOpencodeProvider>> & {
  createGoogleAiPlanProvider: typeof createGoogleAiPlanProvider;
};
const opencode = async () => (await packagedPlugin("opencode")) as OpencodePackage;

for (const [agent, load, bundled] of [
  ["claude", claude, createClaudeProvider()],
  ["codex", codex, createCodexProvider()],
  ["opencode", async () => (await opencode()).default, createOpencodeProvider()],
] as const)
  test(`the built ${agent} package passes the agent contract and describes programs the runner accepts`, async () => {
    const provider = (await load())();
    const selected = { ...provider, runnerIntegrationId: agent };
    const restored = await runAgentProviderContract(selected, true);
    expect(restored.restoresSessions).toBe(true);
    expect(restored.methods).toContain("session/load");
    if (agent !== "opencode") {
      const fresh = await runAgentProviderContract(selected, false);
      expect(fresh.methods).toContain("session/new");
      expect(fresh.methods).not.toContain("session/load");
      const models = provider.models!();
      expect(models).toEqual(bundled.models!());
      expect(models.filter((m) => m.default)).toHaveLength(1);
      expect(new Set(models.map((m) => m.id)).size).toBe(models.length);
    }
    const implementation = {
      ...{ kind: "package", package: `@pmdroid/paws-plugin-${agent}` },
      version: provider.definition.implementationVersion,
      sha256: "a".repeat(64),
    };
    const target = RunnerPluginAgentTargetSchema.parse({ ...provider.program, implementation });
    expect(target.agent).toBe(agent);
    expect(target.program.args).toEqual([...agentAccessProfile(agent)!.args]);
    // Why: OpenCode reviews over ACP and has no review tool.
    expect(Object.keys(target.review ?? {})).toEqual(
      agent === "opencode" ? [] : ["linux-x64", "linux-arm64"],
    );
    const { package: name, packages } = agents[agent];
    const native = {
      claude: "@anthropic-ai/claude-agent-sdk",
      codex: "@openai/codex",
      opencode: name,
    };
    // Security: The installer checks only listed packages, so every build of the agent must be listed.
    for (const pin of packages)
      if (pin.name === name || pin.name.startsWith(native[agent]))
        expect(target.packages.map((listed) => listed.name)).toContain(pin.name);
    expect(provider.signIns.map(({ id }) => id)).toEqual(bundled.signIns.map(({ id }) => id));
    expect(provider.defaultSignIn).toEqual(bundled.defaultSignIn);
  });

test("a device sign-in made with the bundled copy renews with the package, and back", async () => {
  const fake = fakeCodexOAuth(Date.now);
  try {
    const packaged = (await codex())(undefined, fake.issuer);
    const bundled = createCodexProvider(fake.issuer);
    const device = (provider: AgentProvider) => {
      const method = agentSignIn(provider, "subscription", null);
      if (method.kind !== "device") throw new Error("wrong sign-in");
      return method;
    };
    const auth = {
      auth_mode: "chatgpt",
      tokens: { access_token: "old", id_token: "old", refresh_token: "refresh-secret" },
    };
    let saved = {
      files: [
        {
          path: ".codex/auth.json",
          data: Buffer.from(JSON.stringify(auth)).toString("base64"),
        },
      ],
      expiresAt: 0,
    } as Awaited<ReturnType<ReturnType<typeof device>["refresh"]>>;
    const stored = () => JSON.parse(Buffer.from(saved.files[0]!.data, "base64").toString()).tokens;
    const seen = [stored().refresh_token];
    for (const provider of [packaged, bundled, packaged]) {
      saved = await device(provider).refresh(saved);
      seen.push(stored().refresh_token);
      const files = device(provider).runnerFiles(saved);
      expect(files).toEqual(runnerAccessFiles([bundled], "codex", JSON.stringify(saved.files)));
      expect(JSON.stringify(files.map(({ data }) => atob(data)))).not.toContain("refresh-secret");
    }
    expect(new Set(seen).size).toBe(4);
  } finally {
    await fake.close();
  }
});

test("an OpenCode device sign-in made with the bundled copy renews with the package, and back", async () => {
  const fake = fakeOpencodeConsole("previous");
  try {
    const providers = [
      (await opencode()).default(undefined, fake.server),
      createOpencodeProvider(fake.server),
    ];
    const value = {
      ...{ type: "oauth", methodID: "device", access: "old", refresh: "previous" },
      metadata: { server: fake.server, accountID: "old-id", email: "member@example.org" },
    };
    const data = Buffer.from(JSON.stringify(value)).toString("base64");
    let saved = { files: [{ path: ".paws/opencode-credential.json", data }], expiresAt: 0 };
    const seen = new Set(["previous"]);
    for (const provider of [...providers, providers[0]!]) {
      const method = agentSignIn(provider, "subscription", "device");
      if (method.kind !== "device") throw new Error("wrong sign-in");
      const next = await method.refresh(saved);
      saved = { files: next.files.map((file) => ({ ...file })), expiresAt: next.expiresAt };
      seen.add(JSON.parse(atob(saved.files[0]!.data)).refresh);
      expect(method.runnerFiles(saved)).toEqual(
        runnerAccessFiles(providers.slice(1), "opencode", JSON.stringify(saved.files)),
      );
    }
    expect(seen.size).toBe(4);
  } finally {
    await fake.close();
  }
});

test("a Google AI plan sign-in made with the bundled copy renews with the package, and back", async () => {
  const now = () => 1_800_000_000_000;
  const fake = fakeGoogleOAuth(now);
  try {
    const packaged = await opencode();
    const providers = [
      createOpencodeProvider(
        ...([undefined, now, undefined] as const),
        createGoogleAiPlanProvider(fake.endpoints, now),
      ),
      packaged.default(
        undefined,
        ...([undefined, now, undefined] as const),
        packaged.createGoogleAiPlanProvider(fake.endpoints, now),
      ),
    ];
    const [bundled, installed] = providers.map((provider) => {
      const method = provider.signIns.find(({ kind }) => kind === "browser");
      if (method?.kind !== "browser") throw new Error("wrong sign-in");
      return method;
    });
    const { url, flow } = await bundled!.start({ askConsentAgain: false });
    const query = new URL(url).searchParams;
    fake.options.nonce = query.get("nonce")!;
    const address = `http://127.0.0.1:8085/oauth2callback?state=${query.get("state")}&code=c0de`;
    const result = await installed!.finish(flow, address);
    if (result.state !== "signed-in") throw new Error(result.state);
    let saved = result.credential;
    for (const method of [installed!, bundled!, installed!]) {
      saved = await method.refresh(saved);
      const files = installed!.runnerFiles(saved);
      expect(files).toEqual(bundled!.runnerFiles(saved));
      expect(JSON.stringify(files.map(({ data }) => atob(data)))).not.toContain("refresh-");
    }
  } finally {
    await fake.close();
  }
});

test.each([
  ["claude", "Anthropic", "https://api.anthropic.com/v1/models"],
  ["codex", "OpenAI", "https://api.openai.com/v1/models"],
] as const)(
  "%s checks only the selected vendor and accepts a replacement after refusal",
  async (agent, vendor, nativeUrl) => {
    let status = 401;
    let calls = 0;
    let key = "";
    let url = "";
    const request = async (target: string, init?: RequestInit) => {
      calls++;
      expect(target).toBe(url);
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      const anthropic = target === "https://api.anthropic.com/v1/models";
      expect(headers.get("authorization")).toBe(anthropic ? null : "Bearer " + key);
      expect(headers.get("x-api-key")).toBe(anthropic ? key : null);
      return Response.json({ message: key }, { status });
    };
    const providers =
      agent === "claude"
        ? [
            createClaudeProvider(undefined, undefined, request),
            (await claude())(undefined, undefined, undefined, request),
          ]
        : [
            createCodexProvider(undefined, undefined, request),
            (await codex())(undefined, undefined, undefined, request),
          ];
    for (const provider of providers) {
      for (const id of ["api-key", "openrouter"] as const) {
        const selected = agentSignIn(provider, "api_key", id);
        if (selected.kind !== "api-key") throw new Error("wrong sign-in");
        const expected = id === "openrouter" ? "OpenRouter" : vendor;
        expect(selected.vendor).toBe(expected);
        url = id === "openrouter" ? "https://openrouter.ai/api/v1/key" : nativeUrl;
        key = "synthetic-" + agent + "-" + id;
        status = 401;
        expect(await selected.check(key)).toBe(false);
        status = 403;
        expect(await selected.check(key)).toBe(false);
        status = 429;
        await expect(selected.check(key)).rejects.toThrow(
          new Error(expected + " key check failed with status 429"),
        );
        status = 200;
        key += "-replacement";
        expect(await selected.check(key)).toBe(true);
      }
      expect(() => agentSignIn(provider, "api_key", "missing")).toThrow(
        "Unknown agent sign-in method",
      );
    }
    expect(calls).toBe(16);
  },
);

test("a Claude token stored by the bundled copy gives a runner the same access with the package", async () => {
  const token = "sk-ant-oat01-sample";
  const accept = async () => true;
  const providers = [
    createClaudeProvider(() => 1000, accept),
    (await claude())(undefined, () => 1000, accept),
  ];
  const methods = providers.map((provider) => {
    const method = agentSignIn(provider, "subscription", null);
    if (method.kind !== "token") throw new Error("wrong sign-in");
    return method;
  });
  const saved = (await methods[0]!.check(token))!;
  expect(methods[1]!.runnerFiles(saved)).toEqual(methods[0]!.runnerFiles(saved));
  expect(methods[1]!.tokenHealth!(saved, 2000)).toEqual(methods[0]!.tokenHealth!(saved, 2000));
  expect(await methods[1]!.check(token)).toEqual(saved);
  expect(await methods[1]!.check("wrong")).toBeNull();
});

test("the three installed packages start with Paws", async () => {
  const folder = await mkdtemp(join(tmpdir(), "codex-package-"));
  const { db, close } = await tempStore();
  try {
    for (const agent of ["claude", "codex", "opencode"]) await installPackagedPlugin(db, agent);
    const started = await startInstalledPlugins({
      store: db,
      folder,
      off: false,
    });
    for (const agent of ["claude", "codex", "opencode"])
      expect(started.starts.get(`@pmdroid/paws-plugin-${agent}`)).toEqual([
        { version: "1.1.0", sha256: expect.any(String), problem: null },
      ]);
    expect(started.agentProviders.map(({ definition }) => definition.name).sort()).toEqual([
      "claude",
      "codex",
      "opencode",
    ]);
  } finally {
    await close();
    await rm(folder, { recursive: true, force: true });
  }
});
