import { expect } from "bun:test";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runAgent } from "../src/acp";
import type { AgentProvider } from "../src/plugins";
import { isImplementer } from "../src/config";

// The stage supplies an opaque ID. Only the selected installed integration reaches runAgent.
export async function runAgentProviderContract(
  provider: AgentProvider,
  loadSession: boolean,
  protocolVersion: number = PROTOCOL_VERSION,
) {
  const agent = provider.runnerIntegrationId;
  if (!isImplementer(agent)) throw new Error("Unavailable runner integration");
  const root = await mkdtemp(join(tmpdir(), "provider-"));
  try {
    const trace = join(root, "trace.json"),
      script = join(root, "script.json");
    await writeFile(script, JSON.stringify({ steps: [], loadSession, protocolVersion }));
    const result = await runAgent({
      role: "implementer",
      profile: { agent, model: null },
      itemId: "sample",
      runId: "contract",
      prompt: "",
      prepareOnly: true,
      checkpoint: false,
      worktreePath: root,
      pawsRoot: join(root, ".paws"),
      resume: { sessionId: "saved", replayPrompt: "" },
      command: process.execPath,
      args: [new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname, trace, script],
    });
    if (result.auth?.protocolVersion !== PROTOCOL_VERSION)
      throw new Error("Unsupported ACP version");
    const { methods } = JSON.parse(await readFile(trace, "utf8"));
    expect(methods).not.toContain("authenticate");
    expect(methods).not.toContain("session/prompt");
    return {
      methods,
      version: result.auth.agentVersion,
      restoresSessions: provider.restoresSessions,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
