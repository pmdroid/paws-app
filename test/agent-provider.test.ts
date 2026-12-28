import { createOpencodeProvider } from "./plugin-sources";
import { expect, test } from "bun:test";
import type { InferenceProtocol } from "../src/core";
import { declaredProgram, INTEGRITY } from "./agent-package";
import { runAgentProviderContract } from "./agent-provider-contract";
import {
  agentRunner,
  agentSignIn,
  createAgentProviderRegistry,
  createFakeAgentProvider,
  runnerAgentRules,
  type AgentProvider,
} from "../src/plugins";

const sample = createFakeAgentProvider();
const host = {
  builtins: [],
  allowed: new Set(["sample-agent"]),
  installed: () => [sample],
};

test("the host keeps shipped agents available without installed ones and preserves default profiles", () => {
  const builtins = ["claude", "codex", "opencode"].map((id) => createFakeAgentProvider(id, id));
  const registry = createAgentProviderRegistry({
    ...host,
    builtins,
    installed: undefined,
  });
  expect(registry.list().map((entry) => entry.name)).toEqual(["claude", "codex", "opencode"]);
  expect(registry.resolve("claude").runnerIntegrationId).toBe("claude");
  expect(registry.resolve("codex").runnerIntegrationId).toBe("codex");
  expect(() => registry.resolve("sample-agent")).toThrow(/disallowed/);
});

test("discovery, stage selection and sign-ins use scoped IDs", async () => {
  const registry = createAgentProviderRegistry(host);
  expect(registry.list()).toEqual([
    { kind: "agent-provider", name: "sample-agent", implementationVersion: "0.2.0", apiVersion: 1 },
  ]);
  const provider = registry.resolve("sample-agent");
  expect(provider.models?.()[0]).toMatchObject({ efforts: ["low", "high"], fast: false });
  const method = agentSignIn(provider);
  if (method.kind !== "token") throw new Error("wrong default");
  expect(method.id).toBe("plan");
  expect(await method.check("wrong")).toBeNull();
  expect(() => agentSignIn(provider, "removed")).toThrow();
  expect(() => agentSignIn(provider, null)).toThrow();
  expect(() => registry.resolve("unknown")).toThrow();
  const denied = createAgentProviderRegistry({ ...host, allowed: new Set<string>() });
  expect(denied.list()).toEqual([]);
  expect(() => denied.resolve("sample-agent")).toThrow();
});

test("an installed package can't bring its own part for the runner", () => {
  const runner = { ...agentRunner("claude"), program: () => "/tmp/other" };
  const install = (provider: AgentProvider) =>
    createAgentProviderRegistry({
      ...host,
      allowed: new Set(["claude", "sample-agent"]),
      installed: () => [Object.assign({}, provider, { runner })],
    });
  expect(install(sample).list()).toMatchObject([{ name: "sample-agent" }]);
  expect(agentRunner("sample-agent")).toBeUndefined();
  expect(runnerAgentRules("sample-agent")).toBeUndefined();
  expect(() => install(createFakeAgentProvider("claude", "claude"))).toThrow(/reserved/);
});

test("ambiguous registrations and installation instructions fail before discovery", () => {
  const register = (changes: Partial<AgentProvider>) =>
    createAgentProviderRegistry({ ...host, installed: () => [{ ...sample, ...changes }] });
  expect(() => createAgentProviderRegistry({ ...host, installed: () => [sample, sample] })).toThrow(
    /Duplicate plugin/,
  );
  expect(() => register({ signIns: [...sample.signIns, ...sample.signIns] })).toThrow(
    /duplicate sign-in/,
  );
  expect(() => register({ defaultSignIn: { subscription: "key" } })).toThrow(/default/);
  expect(() => register({ defaultSignIn: {} })).toThrow(/default/);
  expect(() => register({ signIns: [], defaultSignIn: {} })).toThrow(/Incomplete/);
  const inference = { ownProvider: "sample", protocols: ["openai-chat"] } as const;
  expect(() => register({ signIns: [], defaultSignIn: {}, inference })).not.toThrow();
  const browser = createOpencodeProvider().signIns[1];
  expect(browser.quotaRecheckMs).toBe(86_400_000);
  for (const quotaRecheckMs of [59_999, 60_000.1, 86_400_001])
    expect(() =>
      register({ signIns: [...sample.signIns, { ...browser, quotaRecheckMs }] }),
    ).toThrow(/quota recheck interval/);
  for (const runnerIntegrationId of [
    "unknown",
    "constructor",
    "./bin",
    "npm:example",
    "codex --unsafe",
    "owner/repo",
  ])
    expect(() => register({ runnerIntegrationId })).toThrow(/integration/);
});

test("a plugin whose agent has a bad lockfile doesn't load, and the error names the package", () => {
  const program = declaredProgram("sample-agent", "1.0.0", sample.restoresSessions);
  const lock = JSON.parse(program.lockfile);
  const load = (changes: object, packages: object = {}) =>
    createAgentProviderRegistry({
      ...host,
      installed: () => [
        {
          ...sample,
          runnerIntegrationId: "plugin",
          program: {
            ...program,
            lockfile: JSON.stringify({ ...lock, packages: { ...lock.packages, ...packages } }),
            ...changes,
          },
        },
      ],
    });
  expect(load({}).list()).toHaveLength(1);
  const url = "https://example.invalid/left-pad.tgz";
  for (const [entry, reason] of [
    [["left-pad@1.0.0", url, {}, INTEGRITY], /left-pad from another place than npm/],
    [[`left-pad@${url}`, {}, INTEGRITY], /no exact npm version for left-pad/],
    [["left-pad@1.0.0", "", {}], /no sha512 for left-pad/],
    [["left-pad@1.0.0", "", {}, "sha1-AAAA"], /no sha512 for left-pad/],
    [["left-pad@^1.0.0", "", {}, INTEGRITY], /no exact npm version for left-pad/],
  ] as const)
    expect(() => load({}, { "left-pad": entry })).toThrow(reason);
  expect(() => load({ program: { ...program.program, package: "@acme/other" } })).toThrow(
    /"sample-agent".*program's package @acme\/other/,
  );
  expect(() => load({ review: { package: "@acme/none", command: "bin/review" } })).toThrow(
    /review program's package @acme\/none/,
  );
  expect(() => load({ version: "1.0.1" })).toThrow(/@acme\/acp 1\.0\.0/);
  expect(() => load({ lockfile: " ".repeat(65_537) })).toThrow();
});

test("an agent names at least one format for inference providers, and only known ones", () => {
  const register = (protocols?: readonly string[]) =>
    createAgentProviderRegistry({
      ...host,
      installed: () => [{ ...sample, inference: { protocols: protocols as InferenceProtocol[] } }],
    });
  register(["openai-chat"]);
  for (const protocols of [undefined, [], ["grpc"], ["openai-chat", "grpc"]])
    expect(() => register(protocols)).toThrow(
      '"sample-agent" names no format for inference providers that Paws knows.',
    );
});

test("a chosen provider restores only when ACP initialize advertises loadSession", async () => {
  const provider = createAgentProviderRegistry(host).resolve("sample-agent");
  const restored = await runAgentProviderContract(provider, true);
  expect(restored.version).toBe("0.0.0");
  expect(restored.restoresSessions).toBe(true);
  expect(restored.methods).toContain("session/load");
  const fresh = await runAgentProviderContract(provider, false);
  expect(fresh.methods).toContain("session/new");
  expect(fresh.methods).not.toContain("session/load");
  await expect(runAgentProviderContract(provider, true, 99)).rejects.toThrow(
    /Unsupported ACP version/,
  );
});

test("agent IDs have one reserved namespace and the gate controls membership", () => {
  for (const id of ["claude", "codex", "opencode", "grok", "constructor", "a".repeat(65)])
    expect(() =>
      createAgentProviderRegistry({ ...host, installed: () => [createFakeAgentProvider(id)] }),
    ).toThrow(/reserved/);
  expect(createAgentProviderRegistry(host).find("sample-agent")?.label).toBe("Sample agent");
  expect(createAgentProviderRegistry({ ...host, allowed: new Set() }).list()).toEqual([]);
});
