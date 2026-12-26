import type { AgentProvider } from "../../../src/plugins/api";
import { createClaudeProvider } from "../../../src/plugins/builtins/claude";
import { version } from "../package.json";
import pins from "./pins.json";

const pinned = (name: string) => pins.packages.find((pin) => pin.name === name)!;
const review = (platform: string) => {
  const { name, ...build } = pinned(`${pins.native}-${platform}`);
  return {
    ...build,
    packages: [{ name, ...build }],
    program: { package: name, command: "claude" },
  };
};

const program = {
  id: "claude",
  agent: "claude",
  version: pins.version,
  integrity: pinned(pins.adapter).integrity,
  nativeVersion: null,
  packages: pins.packages,
  program: {
    package: pins.adapter,
    command: "dist/index.js",
    args: [],
    limitPhrases: [],
    restoresSessions: true,
  },
  review: { "linux-x64": review("linux-x64"), "linux-arm64": review("linux-arm64") },
} satisfies AgentProvider["program"];

/* Why: One source for both copies while Paws still ships Claude. The code moves here when the bundled copy goes. */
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
