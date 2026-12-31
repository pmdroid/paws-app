import { agentsYaml } from "../fixture-agents";
import { runAgent, type RunAgentOptions } from "../../src/acp";
import { readMirrorRepositoryConfig } from "../../src/repository-config";
import { cloneRunnerPg } from "../e2e-harness";
import { ACME_B, type Proof } from "./harness";
import { checksOf } from "../closeout-runner";

const configPath = ".agents/paws.yaml";
const config = (mode: "notify" | "poll") => `${agentsYaml()}closeout: { check_results: ${mode} }\n`;
const implementerInputs: RunAgentOptions[] = [];

export default {
  covers: ["src/repository-config/**", "src/loop/orchestrator.ts", "src/runner-backend/index.ts"],
  summary: "Trusted main opts the implementer into Closeout notifications and back out to polling.",
  files: { [configPath]: config("notify") },
  readRepositoryConfig: (mirror) => readMirrorRepositoryConfig(mirror),
  remoteExecution: (db) => ({
    agentForSession: () => runAgent,
    agentForItem: () =>
      cloneRunnerPg(
        { owner: "acme", repo: "widgets" },
        async (options) => {
          if (options.role === "implementer" && !options.prepareOnly && !checksOf(options))
            implementerInputs.push(options);
          return runAgent(options);
        },
        db,
      ),
  }),
  agent: () => [],
  async run(proof) {
    await proof.start();
    const notified = await proof.waitFor(
      "first implementer is dispatched",
      () => !!implementerInputs[0],
    );
    proof.expect(
      "main's notify setting reaches the first implementer",
      notified && implementerInputs[0]?.closeoutCheckResults === "notify",
      { closeoutCheckResults: implementerInputs[0]?.closeoutCheckResults },
    );
    await proof.pushToMain(configPath, config("poll"), "Use polling for Closeout checks");
    await proof.start(ACME_B);
    const second = await proof.waitFor(
      "second implementer is dispatched",
      () => !!implementerInputs[1],
    );
    proof.expect(
      "main's poll setting omits the notification field",
      second && !Object.hasOwn(implementerInputs[1]!, "closeoutCheckResults"),
      { closeoutCheckResults: implementerInputs[1]?.closeoutCheckResults },
    );
  },
} satisfies Proof;
