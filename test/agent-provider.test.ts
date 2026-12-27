import { createOpencodeProvider } from "./plugin-sources";
import { expect, test } from "bun:test";
import { runAgentProviderContract } from "./agent-provider-contract";
import { AGENT_PACKAGES } from "../src/agent-catalog";
import { emptyConfigFile, loadDeploymentDefaults, resolveAgentProfiles } from "../src/config";
import {
  agentSignIn,
  createAgentProviderRegistry,
  createFakeAgentProvider,
  type AgentProvider,
} from "../src/plugins";

const sample = createFakeAgentProvider();
const host = {
  integrations: AGENT_PACKAGES,
  builtins: [],
  pluginSystem: true,
  allowed: new Set(["sample-agent"]),
  experimental: () => [sample],
};

test("the host keeps shipped agents available with plugins off and preserves default profiles", () => {
  const builtins = ["claude", "codex", "opencode"].map((id) => createFakeAgentProvider(id, id));
  const registry = createAgentProviderRegistry({
    ...host,
    builtins,
    pluginSystem: false,
    experimental: () => {
      throw new Error("initialized while off");
    },
  });
  const defaults = resolveAgentProfiles(emptyConfigFile(loadDeploymentDefaults({})));
  expect(registry.list().map((entry) => entry.name)).toEqual(["claude", "codex", "opencode"]);
  expect(registry.resolve(defaults.implementer.agent).runnerIntegrationId).toBe("claude");
  expect(registry.resolve(defaults.reviewer.agent).runnerIntegrationId).toBe("codex");
  expect(() => registry.resolve("sample-agent")).toThrow(/disallowed/);
});

test("discovery, stage selection and sign-ins use scoped IDs", async () => {
  const registry = createAgentProviderRegistry(host);
  expect(registry.list()).toEqual([
    { kind: "agent-provider", name: "sample-agent", implementationVersion: "0.2.0", apiVersion: 1 },
  ]);
  const provider = registry.resolve("sample-agent");
  expect(provider.models?.()[0]).toMatchObject({ efforts: ["low", "high"], fast: false });
  expect(agentSignIn(provider, "subscription", null).id).toBe("plan");
  const method = agentSignIn(provider, "api_key");
  if (method.kind !== "api-key") throw new Error("wrong billing default");
  expect(await method.check("sample")).toBe(true);
  expect(() => agentSignIn(provider, "subscription", "key")).toThrow();
  expect(() => agentSignIn(provider, "subscription", "removed")).toThrow();
  expect(() => registry.resolve("unknown")).toThrow();
  const denied = createAgentProviderRegistry({ ...host, allowed: new Set<string>() });
  expect(denied.list()).toEqual([]);
  expect(() => denied.resolve("sample-agent")).toThrow();
});

test("ambiguous registrations and installation instructions fail before discovery", () => {
  const register = (changes: Partial<AgentProvider>) =>
    createAgentProviderRegistry({ ...host, experimental: () => [{ ...sample, ...changes }] });
  expect(() =>
    createAgentProviderRegistry({ ...host, experimental: () => [sample, sample] }),
  ).toThrow(/Duplicate plugin/);
  expect(() => register({ signIns: [...sample.signIns, ...sample.signIns] })).toThrow(
    /duplicate sign-in/,
  );
  expect(() => register({ defaultSignIn: { subscription: "key", api_key: "key" } })).toThrow(
    /default/,
  );
  expect(() => register({ defaultSignIn: { subscription: "plan" } })).toThrow(/default/);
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
      createAgentProviderRegistry({ ...host, experimental: () => [createFakeAgentProvider(id)] }),
    ).toThrow(/reserved/);
  expect(createAgentProviderRegistry(host).labels().get("sample-agent")).toBe("Sample agent");
  expect(createAgentProviderRegistry({ ...host, pluginSystem: false }).labels().size).toBe(0);
});
