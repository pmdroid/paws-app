import type { AgentProvider } from "../../../src/plugins/api";
import { createCodexProvider } from "../../../src/plugins/builtins/codex";
import { version } from "../package.json";
import pins from "./pins.json";

const { adapter, native, platforms } = pins;
const review = (platform: keyof typeof platforms, folder: string) => {
  const { name, ...build } = platforms[platform];
  return {
    ...build,
    packages: [platforms[platform]],
    program: { package: name, command: `vendor/${folder}/bin/codex` },
  };
};

export const program = {
  id: "codex",
  agent: "codex",
  version: adapter.version,
  integrity: adapter.integrity,
  nativeVersion: null,
  packages: [adapter, native, ...Object.values(platforms)],
  program: {
    package: adapter.name,
    command: "dist/index.js",
    args: [],
    limitPhrases: ["usage limit exceeded"],
    restoresSessions: true,
  },
  review: {
    "linux-x64": review("linux-x64", "x86_64-unknown-linux-musl"),
    "linux-arm64": review("linux-arm64", "aarch64-unknown-linux-musl"),
  },
} satisfies AgentProvider["program"];

/* Why: One source for both copies while Paws still ships Codex. The code moves here when the bundled copy goes. */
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
