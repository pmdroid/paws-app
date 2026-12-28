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

// Why: The sign-in tests run the package's own Google sign-in against a fake Google.
export { createGoogleAiPlanProvider } from "./google-ai-plan";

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
