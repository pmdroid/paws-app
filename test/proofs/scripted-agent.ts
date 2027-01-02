import { linearRun } from "../real/linear-run";
import { repositoryFiles, standInServices } from "../real/stand-ins";
import { runSteps } from "../real/steps";
import { PRICES } from "./fixtures/standalone-agent";
import { withScriptedPaws } from "./fixtures/scripted-paws";
import type { Proof } from "./harness";

export default {
  covers: ["test/real/**", "src/runner-runtime/**", "src/acp/**"],
  summary:
    "The agent and the repository of the real test runs work with Paws: the scripted agent calls a tool of Paws, writes the run's file and commits it, and the pull request is merged without a second try",
  files: repositoryFiles,
  agent: () => [],
  run: (proof) =>
    withScriptedPaws(
      proof,
      {},
      async ({ paws, repositories, failures, refused, wait }) => {
        proof.expect(
          "Paws works in one repository",
          repositories.join() === "acme/widgets",
          repositories,
        );
        const steps = runSteps(() => {});
        await linearRun({
          ...{ runId: "run1", store: paws.store, steps, say: () => {}, wait },
          ...standInServices(paws, proof),
          account: {
            title: "Boat",
            vmName: (id) => id,
            vm: async () => null,
            vms: async () => [],
            remove: async () => {},
          },
          network: { remove: async () => {} },
        }).catch(() => {});
        for (const { name, ok, problem } of steps.steps) proof.expect(name, ok, problem);
        proof.expect("the run went through every step", steps.steps.length === 10, steps.steps);
        proof.expect("no part of the computer failed", failures.length === 0, failures);
        proof.expect(
          "nothing else outside this computer was asked for, except prices",
          refused.every((url) => PRICES.includes(url)),
          [...new Set(refused)],
        );
      },
      120_000,
    ),
} satisfies Proof;
