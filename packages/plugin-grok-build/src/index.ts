import type { AgentProvider } from "../../../src/plugins/api";
import { createGrokBuildProvider } from "./plugin";
import { version } from "../package.json";
import pins from "./pins.json";

const program = {
  id: "grok-build",
  agent: "grok-build",
  version: pins.version,
  integrity: pins.packages.find(({ name }) => name === pins.adapter)!.integrity,
  nativeVersion: null,
  packages: pins.packages,
  program: {
    package: pins.adapter,
    command: "bin/grok",
    args: ["--no-auto-update", "agent", "stdio"],
    limitPhrases: [],
    restoresSessions: true,
  },
} satisfies AgentProvider["program"];

export default function plugin(
  _host?: unknown,
  ...options: Parameters<typeof createGrokBuildProvider>
): AgentProvider {
  const grok = createGrokBuildProvider(...options);
  return {
    ...grok,
    definition: { ...grok.definition, implementationVersion: version },
    runnerIntegrationId: "plugin",
    program,
  };
}
