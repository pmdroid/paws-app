import { lockedVersion, type AgentProvider } from "../../../src/plugins/api";
import { createCodexProvider } from "./plugin";
import { version } from "../package.json";
import lockfile from "./agent.lock" with { type: "text" };

const adapter = "@agentclientprotocol/codex-acp";
const program = {
  agent: "codex",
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
      "linux-x64": "@openai/codex-linux-x64",
      "linux-arm64": "@openai/codex-linux-arm64",
    },
    command: {
      "linux-x64": "vendor/x86_64-unknown-linux-musl/bin/codex",
      "linux-arm64": "vendor/aarch64-unknown-linux-musl/bin/codex",
    },
  },
  lockfile,
} satisfies AgentProvider["program"];

export default function plugin(
  _host?: unknown,
  ...options: Parameters<typeof createCodexProvider>
): AgentProvider {
  const codex = createCodexProvider(...options);
  return {
    ...codex,
    definition: { ...codex.definition, implementationVersion: version },
    runnerIntegrationId: "plugin",
    program,
  };
}
