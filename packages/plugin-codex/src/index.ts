import type { AgentProvider } from "../../../src/plugins/api";
import { createCodexProvider } from "../../../src/plugins/builtins/codex";
import { version } from "../package.json";
import pins from "./pins.json";

// Why: Codex publishes the build for each platform as another version of the same package.
const review = (platform: string, folder: string) => {
  const { name, ...build } = pins.packages.find((pin) => pin.version.endsWith(`-${platform}`))!;
  return {
    ...build,
    packages: [{ name, ...build }],
    program: { package: name, command: `vendor/${folder}/bin/codex` },
  };
};

const program = {
  id: "codex",
  agent: "codex",
  version: pins.version,
  integrity: pins.packages.find(({ name }) => name === pins.adapter)!.integrity,
  nativeVersion: null,
  packages: pins.packages,
  program: {
    package: pins.adapter,
    command: "dist/index.js",
    args: [],
    limitPhrases: [],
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
