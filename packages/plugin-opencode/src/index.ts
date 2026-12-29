import { lockedVersion, type AgentProvider } from "../../../src/plugins/api";
import { createOpencodeProvider } from "./plugin";
import { version } from "../package.json";
import lockfile from "./agent.lock" with { type: "text" };

// Why: The baseline build also runs on processors without AVX2.
const names = {
  "linux-x64": "@opencode/cli-linux-x64-baseline",
  "linux-arm64": "@opencode/cli-linux-arm64",
};
const program = {
  agent: "opencode",
  version: lockedVersion(lockfile, names["linux-x64"]),
  program: {
    package: names,
    command: "bin/opencode",
    args: ["acp"],
    limitPhrases: [],
    restoresSessions: true,
  },
  lockfile,
} satisfies AgentProvider["program"];

export default function plugin(): AgentProvider {
  const opencode = createOpencodeProvider();
  return {
    ...opencode,
    definition: { ...opencode.definition, implementationVersion: version },
    runnerIntegrationId: "plugin",
    program,
  };
}
