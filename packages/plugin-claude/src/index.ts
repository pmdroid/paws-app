import { lockedVersion, type AgentProvider } from "../../../src/plugins/api";
import { createClaudeProvider } from "./plugin";
import { version } from "../package.json";
import lockfile from "./agent.lock" with { type: "text" };

const adapter = "@agentclientprotocol/claude-agent-acp";
const program = {
  agent: "claude",
  version: lockedVersion(lockfile, adapter),
  program: {
    package: adapter,
    command: "dist/index.js",
    args: [],
    limitPhrases: [],
    restoresSessions: true,
  },
  review: {
    package: {
      "linux-x64": "@anthropic-ai/claude-agent-sdk-linux-x64",
      "linux-arm64": "@anthropic-ai/claude-agent-sdk-linux-arm64",
    },
    command: "claude",
  },
  lockfile,
} satisfies AgentProvider["program"];

export default function plugin(
  _host?: unknown,
  ...options: Parameters<typeof createClaudeProvider>
): AgentProvider {
  const claude = createClaudeProvider(...options);
  return {
    ...claude,
    definition: { ...claude.definition, implementationVersion: version },
    runnerIntegrationId: "plugin",
    program,
  };
}
