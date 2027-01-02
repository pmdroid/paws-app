import { agentsYaml } from "../fixture-agents";
import { readAlerts } from "../../src/alerts";
import { getPolicyOutage } from "../../src/db";
import { setJournalSink } from "../../src/journal";
import { getQuestion } from "../../src/questions";
import { readMirrorRepositoryConfig } from "../../src/repository-config";
import { ACME, ACME_B, type Proof } from "./harness";

const path = ".agents/paws.yaml";

export default {
  covers: ["src/loop/orchestrator.ts", "src/loop/policy-outage.ts", "src/repository-config/**"],
  summary: "Both queued issues start after main gets a valid repository config.",
  repositoryConfig: null,
  readRepositoryConfig: (mirror) => readMirrorRepositoryConfig(mirror),
  agent: () => [],
  async run(proof) {
    const outage = () => getPolicyOutage(proof.store, ACME.repository);
    const holdLines = new Set<string>();
    const restore = setJournalSink((line) => {
      if (line.includes(" has no usable ")) holdLines.add(line);
    });
    try {
      await proof.start();
      const message = `${ACME.repository} has no usable \`${path}\` on main (\`${path}\` is not committed on the branch that work starts from. Paws takes its agents and where its VMs run from this file.`;
      const held = (id: string) =>
        [...holdLines].some((line) => line.startsWith(`item ${id} held: ${message}`));
      const firstObserved = await proof.waitFor(
        "first issue is held or starts",
        () => held(ACME.identifier) || proof.launches.length > 0,
      );
      const firstHeld = firstObserved && held(ACME.identifier);
      const recorded = await outage();
      const questionId = recorded?.questionId;
      const question = questionId ? await getQuestion(proof.store, questionId) : null;
      proof.expect(
        "the first issue stays queued without an agent turn and asks about the missing file",
        firstHeld &&
          (await proof.itemState(ACME)) === "queued" &&
          proof.launches.length === 0 &&
          recorded?.path === path &&
          question?.body.includes(message) === true,
        { recorded, question: question?.body, holdLines: [...holdLines] },
      );

      if (!firstHeld) return;
      await proof.start(ACME_B);
      const secondHeld = await proof.waitFor("second issue is held", () => held(ACME_B.identifier));
      await proof.checkPolicyBlocks();
      await proof.checkPolicyBlocks();
      await proof.flushPosts();
      const questions = await proof.questions();
      const alerts = await readAlerts(proof.store, Date.now());
      const alert = alerts.find(
        (entry) => entry.id === `closeout_policy_missing:${ACME.repository}`,
      );
      proof.expect(
        "the second issue stays queued, asks once too and shares the alert",
        secondHeld &&
          (await proof.itemState(ACME_B)) === "queued" &&
          proof.launches.length === 0 &&
          (await outage())?.questionId === questionId &&
          questions.length === 2 &&
          alert?.detail.includes(path) === true,
        { questions, alert },
      );

      await proof.pushToMain(path, "version: [", "Add invalid repository config");
      await proof.checkPolicyBlocks();
      proof.expect(
        "an invalid file leaves the original outage open",
        (await outage())?.questionId === questionId,
      );

      await proof.pushToMain(path, agentsYaml(), "Fix repository config");
      await proof.checkPolicyBlocks();
      proof.expect(
        "the repair ends the outage and settles both questions",
        (await outage()) === null &&
          (await proof.questions()).length === 2 &&
          (await proof.questions()).every(({ cancelledAt }) => cancelledAt !== null),
      );
      proof.expect(
        "both agent turns start after the repair",
        await proof.waitFor("both turns", () => proof.launches.length === 2),
      );
    } finally {
      restore();
    }
  },
} satisfies Proof;
