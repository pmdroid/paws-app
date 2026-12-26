import type { AgentProvider } from "../../../src/plugins/api";
import { createClaudeProvider } from "../../../src/plugins/builtins/claude";
import { version } from "../package.json";
import pins from "./pins.json";

const { adapter, native, platforms } = pins;
const review = (platform: keyof typeof platforms) => {
  const { name, ...build } = platforms[platform];
  return {
    ...build,
    packages: [platforms[platform]],
    program: { package: name, command: "claude" },
  };
};

const program = {
  id: "claude",
  agent: "claude",
  version: adapter.version,
  integrity: adapter.integrity,
  nativeVersion: null,
  packages: [adapter, native, ...Object.values(platforms)],
  program: {
    package: adapter.name,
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
