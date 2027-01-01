import {
  createClaudeProvider,
  createCodexProvider,
  createGoogleAiPlanProvider,
  createOpencodeProvider,
  ownAgent,
  renewed,
} from "./plugin-sources";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentAccessProfile } from "../src/acp";
import { runnerSignIn } from "../src/agent-auth";
import { fakeCodexOAuth, fakeGoogleOAuth, fakeOpencodeConsole } from "../src/agent-auth/fake";
import { startInstalledPlugins } from "../src/plugin-packages";
import {
  agentSignIn,
  withSignIns,
  type AgentCredential,
  type AgentProvider,
  type AgentWithSignIns,
  type InferenceProvider,
} from "../src/plugins";
import { agentTarget } from "../src/runner-protocol";
import { runAgentProviderContract } from "./agent-provider-contract";
import { installPackagedPlugin, packagedPlugin, packagedPluginVersion } from "./packaged-plugin";
import { tempStore } from "./pglite";

type Package<Made, Options extends unknown[] = []> = {
  default: (host?: unknown, ...options: Options) => Made;
};
const agentPackage = async (name: string) =>
  ((await packagedPlugin(name)) as Package<AgentProvider>).default();

/* Why: The package of a provider with its own sign-in for this agent. */
async function signInPackage<Options extends unknown[]>(
  name: string,
  agent: string,
  ...options: Options
) {
  const { default: create } = (await packagedPlugin(name)) as Package<InferenceProvider, Options>;
  return withSignIns(await agentPackage(agent), [create(undefined, ...options)]);
}

for (const agent of ["claude", "codex", "opencode"])
  test(`the built ${agent} package passes the agent contract and describes programs the runner accepts`, async () => {
    const provider = await agentPackage(agent);
    const selected = { ...provider, runnerIntegrationId: agent };
    const restored = await runAgentProviderContract(selected, true);
    expect(restored.restoresSessions).toBe(true);
    expect(restored.methods).toContain("session/load");
    const fresh = await runAgentProviderContract(selected, false);
    expect(fresh.methods).toContain("session/new");
    expect(fresh.methods).not.toContain("session/load");
    if (agent !== "opencode") {
      const models = provider.models!();
      expect(models).toEqual(ownAgent(agent).models!());
      expect(models.filter((m) => m.default)).toHaveLength(1);
      expect(new Set(models.map((m) => m.id)).size).toBe(models.length);
    }
    const target = agentTarget(provider.program);
    expect(target.agent).toBe(agent);
    expect(target.program.args).toEqual([...agentAccessProfile(agent)!.args]);
    // Why: OpenCode reviews over ACP and has no review tool.
    expect(target.review === undefined).toBe(agent === "opencode");
    const { lockfile } = target;
    const sha512 = /sha512-([A-Za-z0-9+/])/.exec(lockfile)!;
    const other = sha512[1] === "A" ? "B" : "A";
    const changed = lockfile.replace(sha512[0], `sha512-${other}`);
    expect(agentTarget({ ...provider.program, lockfile: changed }).id).not.toBe(target.id);
  });

test("a device sign-in made with the bundled copy renews with the package, and back", async () => {
  const fake = fakeCodexOAuth(Date.now);
  try {
    const packaged = await signInPackage("openai", "codex", fake.issuer);
    const bundled = createCodexProvider(fake.issuer);
    const device = (provider: AgentWithSignIns) => {
      const method = agentSignIn(provider, "device");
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
    } as AgentCredential;
    const stored = () => JSON.parse(Buffer.from(saved.files[0]!.data, "base64").toString()).tokens;
    const seen = [stored().refresh_token];
    for (const provider of [packaged, bundled, packaged]) {
      saved = await renewed(device(provider).refresh(saved));
      seen.push(stored().refresh_token);
      const files = device(provider).runnerFiles(saved);
      expect(files).toEqual(
        runnerSignIn([bundled], "codex", JSON.stringify(saved.files), "device").files,
      );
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
      await signInPackage("opencode-console", "opencode", fake.server),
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
      const method = agentSignIn(provider, "device");
      if (method.kind !== "device") throw new Error("wrong sign-in");
      const next = await renewed(method.refresh(saved));
      saved = { files: next.files.map((file) => ({ ...file })), expiresAt: next.expiresAt };
      seen.add(JSON.parse(atob(saved.files[0]!.data)).refresh);
      expect(method.runnerFiles(saved)).toEqual(
        runnerSignIn(providers.slice(1), "opencode", JSON.stringify(saved.files), "device").files,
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
    const packaged = (await packagedPlugin("google-ai-plan")) as Package<InferenceProvider> & {
      createGoogleAiPlanProvider: typeof createGoogleAiPlanProvider;
    };
    const providers: AgentWithSignIns[] = [
      createOpencodeProvider(undefined, now, createGoogleAiPlanProvider(fake.endpoints, now)),
      await signInPackage(
        "google-ai-plan",
        "opencode",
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
      saved = await renewed(method.refresh(saved));
      const files = installed!.runnerFiles(saved);
      expect(files).toEqual(bundled!.runnerFiles(saved));
      expect(JSON.stringify(files.map(({ data }) => atob(data)))).not.toContain("refresh-");
    }
  } finally {
    await fake.close();
  }
});

test("a Claude token stored by the bundled copy gives a runner the same access with the package", async () => {
  const token = "sk-ant-oat01-sample";
  const accept = async () => true;
  const providers = [
    createClaudeProvider(() => 1000, accept),
    await signInPackage("anthropic", "claude", () => 1000, accept),
  ];
  const methods = providers.map((provider) => {
    const method = agentSignIn(provider, "setup-token");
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
        {
          version: packagedPluginVersion(agent),
          sha256: expect.any(String),
          problem: null,
          kind: "agent-provider",
          pluginId: agent,
          label: expect.any(String),
        },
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
