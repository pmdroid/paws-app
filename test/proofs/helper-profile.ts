import { loadEnv } from "../../src/config";
import { parseRepositoryConfig } from "../../src/repository-config";
import { type Proof } from "./harness";

export default {
  covers: ["src/config/agents.ts", "src/repository-config/parse.ts"],
  summary: "Old helper settings are ignored at startup and in repository policy.",
  env: {
    PAWS_DEFAULT_HELPER_AGENT: "opencode",
    PAWS_DEFAULT_HELPER_MODEL: "fast",
    PAWS_DEFAULT_HELPER_EFFORT: "low",
  },
  agent: () => [],
  async run(proof) {
    const profiles = loadEnv(process.env).defaults.profiles;
    const p = parseRepositoryConfig("version: 1\nagents:\n  helper: {agent: opencode}\n");
    proof.expect("No helper profile at startup", !("helper" in profiles));
    proof.expect("Policy ignores helper", !p.error && !("helper" in (p.agents ?? {})));
  },
} satisfies Proof;
