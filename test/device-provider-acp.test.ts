import { createCodexProvider, createOpencodeProvider } from "./plugin-sources";
import { expect, test } from "bun:test";
import { createAgentProviderRegistry, agentSignIn } from "../src/plugins";
import { AGENT_PACKAGES } from "../src/agent-catalog";
import { runAgentProviderContract } from "./agent-provider-contract";

for (const create of [createCodexProvider, createOpencodeProvider]) {
  test(`${create.name} uses its installed harness with scripted ACP`, async () => {
    const provider = create();
    const registered = createAgentProviderRegistry({
      integrations: AGENT_PACKAGES,
      builtins: [provider],
      pluginSystem: false,
      allowed: new Set(),
    }).resolve(provider.definition.name);
    const method = agentSignIn(registered, "subscription");
    expect(method.kind).toBe("device");
    const trace = await runAgentProviderContract(registered, provider.restoresSessions);
    expect(trace.methods).toContain(provider.restoresSessions ? "session/load" : "session/new");
  });
}
