import { loadEnv } from "../../src/config";
import { parseRepositoryConfig } from "../../src/repository-config";
import { type Proof } from "./harness";

export default {
  covers: ["src/config/agents.ts", "src/repository-config/parse.ts"],
  summary: "Old agent settings are ignored at startup, and old helper settings in paws.yaml.",
  env: {
    PAWS_DEFAULT_IMPLEMENTER_AGENT: "opencode",
    PAWS_DEFAULT_REVIEWER_AGENT: "opencode",
    PAWS_DEFAULT_HELPER_AGENT: "opencode",
  },
  agent: () => [],
  async run(proof) {
    const { defaults } = loadEnv(process.env);
    const p = parseRepositoryConfig("version: 1\nagents:\n  helper: {agent: opencode}\n");
    proof.expect(
      "No agent comes from the environment",
      !JSON.stringify(defaults).includes("opencode"),
      defaults,
    );
    proof.expect("Policy ignores helper", !p.error && !("helper" in (p.agents ?? {})));
  },
} satisfies Proof;
