import { linkPerson, repositoryFiles, standInServices } from "../../real/stand-ins";
import {
  caseGitHub,
  PULL_REQUEST_CASES,
  pullRequestRepository,
  pullRequestRun,
  type PullRequestCaseName,
} from "../../real/pull-request-run";
import { runSteps } from "../../real/steps";
import type { Proof } from "../harness";
import { PRICES } from "./standalone-agent";
import { withScriptedPaws } from "./scripted-paws";
import { freePorts } from "./standalone-paws";

const RUN = "run1";

/* Why: One case of the real test runs as a proof, so ordinary CI plays it without a VM. */
export function pullRequestProof(name: PullRequestCaseName): Proof {
  return {
    covers: [
      ...["src/loop/**", "src/merge/**", "src/webhooks/**", "src/repository-config/**"],
      ...["packages/plugin-github/**", "test/real/**", "test/proofs/fixtures/**"],
    ],
    summary: `${PULL_REQUEST_CASES[name].title}. GitHub's stand-in reports every event, and runs no checks while there is a conflict`,
    files: pullRequestRepository(repositoryFiles),
    agent: () => [],
    async run(proof) {
      const live = caseGitHub(proof, name, RUN);
      const [port] = freePorts(1);
      const env = { PAWS_WEBHOOK_PORT: String(port), PAWS_WEBHOOK_URL: "https://hooks.example" };
      const steps = runSteps(() => {});
      await withScriptedPaws(
        live.code,
        { env, tick: live.look },
        async ({ paws, failures, refused, wait }) => {
          await linkPerson(paws);
          live.listen(port!);
          try {
            await pullRequestRun({
              ...{ name, runId: RUN, store: paws.store, live, steps, wait },
              ...standInServices(paws, live.code),
            }).catch(() => {});
          } finally {
            await live.stop();
          }
          for (const { name: step, ok, problem } of steps.steps) proof.expect(step, ok, problem);
          proof.expect("no part of the computer failed", failures.length === 0, failures);
          proof.expect(
            "nothing else outside this computer was asked for, except prices",
            refused.every((url) => PRICES.includes(url)),
            [...new Set(refused)],
          );
        },
        160_000,
      );
    },
  };
}
