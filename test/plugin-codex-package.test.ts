import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentAccessProfile } from "../src/acp";
import { runnerAccessFiles } from "../src/agent-auth";
import { fakeCodexOAuth } from "../src/agent-auth/fake";
import { startInstalledPlugins } from "../src/plugin-packages";
import { agentSignIn, createCodexProvider, type AgentProvider } from "../src/plugins";
import { RunnerPluginAgentTargetSchema } from "../src/runner-protocol";
import { runAgentProviderContract } from "./agent-provider-contract";
import { installPackagedPlugin, packagedPlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";

type Package = {
  default: (host?: unknown, ...options: Parameters<typeof createCodexProvider>) => AgentProvider;
};
const load = async () => ((await packagedPlugin("codex")) as Package).default;

test("the built Codex package passes the agent contract and describes a program the runner accepts", async () => {
  const provider = (await load())();
  expect(
    await runAgentProviderContract({ ...provider, runnerIntegrationId: "codex" }, true),
  ).toMatchObject({
    restoresSessions: true,
  });
  const { implementationVersion: version, name } = provider.definition;
  const implementation = {
    ...{ kind: "package", package: "@pmdroid/paws-plugin-codex", version },
    sha256: "a".repeat(64),
  };
  const target = RunnerPluginAgentTargetSchema.parse({ ...provider.program, implementation });
  expect(target.agent).toBe(name);
  expect(target.program.args).toEqual([...agentAccessProfile("codex")!.args]);
  expect(Object.keys(target.review!)).toEqual(["linux-x64", "linux-arm64"]);
  const bundled = createCodexProvider();
  expect(provider.signIns.map(({ id }) => id)).toEqual(bundled.signIns.map(({ id }) => id));
  expect(provider.defaultSignIn).toEqual(bundled.defaultSignIn);
});

test("a device sign-in made with the bundled copy renews with the package, and back", async () => {
  const fake = fakeCodexOAuth(Date.now);
  try {
    const packaged = (await load())(undefined, fake.issuer);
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
      expect(files).toEqual(runnerAccessFiles("codex", JSON.stringify(saved.files)));
      expect(JSON.stringify(files.map(({ data }) => atob(data)))).not.toContain("refresh-secret");
    }
    expect(new Set(seen).size).toBe(4);
  } finally {
    await fake.close();
  }
});

test("the package checks an API key where the bundled copy does", async () => {
  const asked: string[] = [];
  const request = async (url: string, init?: RequestInit) => {
    asked.push(`${url} ${new Headers(init?.headers).get("authorization")}`);
    return new Response(null, { status: asked.length > 2 ? 401 : 200 });
  };
  const options = [undefined, undefined, request] as const;
  const results = [];
  const packaged = (await load())(undefined, ...options);
  for (const provider of [createCodexProvider(...options), packaged, packaged]) {
    const method = agentSignIn(provider, "api_key", null);
    if (method.kind !== "api-key") throw new Error("wrong sign-in");
    results.push(await method.check("key"));
  }
  expect(results).toEqual([true, true, false]);
  expect(new Set(asked).size).toBe(1);
});

test("an installed Codex package starts with Paws", async () => {
  const folder = await mkdtemp(join(tmpdir(), "codex-package-"));
  const { db, close } = await tempStore();
  try {
    await installPackagedPlugin(db, "codex");
    const started = await startInstalledPlugins({
      store: db,
      folder,
      off: false,
      integrations: {},
    });
    expect(started.starts.get("@pmdroid/paws-plugin-codex")).toEqual([
      { version: "0.1.0", problem: null },
    ]);
    expect(started.agentProviders.map(({ definition }) => definition.name)).toEqual(["codex"]);
  } finally {
    await close();
    await rm(folder, { recursive: true, force: true });
  }
});
