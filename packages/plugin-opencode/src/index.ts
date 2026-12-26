import type { AgentProvider } from "../../../src/plugins/api";
import { createOpencodeProvider } from "../../../src/plugins/builtins/opencode";
import { version } from "../package.json";
import pins from "./pins.json";

// Why: The baseline build also runs on processors without AVX2, like the copy that ships with the runner.
const names = {
  "linux-x64": `${pins.native}-linux-x64-baseline`,
  "linux-arm64": `${pins.native}-linux-arm64`,
};

const program = {
  id: "opencode",
  agent: "opencode",
  version: pins.version,
  integrity: pins.packages.find(({ name }) => name === names["linux-x64"])!.integrity,
  nativeVersion: null,
  packages: pins.packages,
  program: {
    package: names,
    command: "bin/opencode",
    args: ["acp"],
    limitPhrases: [],
    restoresSessions: true,
  },
} satisfies AgentProvider["program"];

// Why: The sign-in tests run the package's own Google sign-in against a fake Google.
export { createGoogleAiPlanProvider } from "../../../src/plugins/builtins/opencode/google-ai-plan";

/* Why: One source for both copies while Paws still ships OpenCode. The code moves here when the bundled copy goes. */
export default function plugin(
  _host?: unknown,
  ...options: Parameters<typeof createOpencodeProvider>
): AgentProvider {
  const opencode = createOpencodeProvider(...options);
  return {
    ...opencode,
    definition: { ...opencode.definition, implementationVersion: version },
    runnerIntegrationId: "plugin",
    program,
  };
}
