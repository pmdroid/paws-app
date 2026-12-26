import { readAlerts } from "../../src/alerts";
import { getPolicyOutage } from "../../src/db";
import { setJournalSink } from "../../src/journal";
import { getQuestion } from "../../src/questions";
import { readMirrorRepositoryConfig } from "../../src/repository-config";
import { ACME, ACME_B, type Proof } from "./harness";

const path = ".agents/paws.yaml";
const missing = `\`${path}\` is missing on main`;

export default {
  covers: ["src/loop/orchestrator.ts", "src/loop/policy-outage.ts", "src/repository-config/**"],
  summary: "Both queued issues start after main gets a valid repository config.",
  repositoryConfig: null,
  secondIssue: true,
  readRepositoryConfig: (mirror) => readMirrorRepositoryConfig(mirror),
  agent: () => [],
  async run(proof) {
    const outage = () => getPolicyOutage(proof.store, ACME.repository);
    const holdLines = new Set<string>();
    const restore = setJournalSink((line) => {
      if (line.includes(" has no usable ")) holdLines.add(line);
    });
    try {
      await proof.delegate();
      const message = `${ACME.repository} has no usable \`${path}\` on main (${missing}); Paws starts it once main has one`;
      const hold = (id: string) => `item ${id} held: ${message}`;
      const firstObserved = await proof.waitFor(
        "first issue is held or starts",
        () => holdLines.has(hold(ACME.identifier)) || proof.launches.length > 0,
      );
      const firstHeld = firstObserved && holdLines.has(hold(ACME.identifier));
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
      await proof.delegate(ACME_B);
      const secondHeld = await proof.waitFor("second issue is held", () =>
        holdLines.has(hold(ACME_B.identifier)),
      );
      await proof.flushLinear();
      const questions = proof.linear.elicitationInputs;
      const alerts = await readAlerts(proof.store, Date.now());
      const alert = alerts.find(
        (entry) => entry.id === `closeout_policy_missing:${ACME.repository}`,
      );
      proof.expect(
        "the second issue stays queued and shares the first question and alert",
        secondHeld &&
          (await proof.itemState(ACME_B)) === "queued" &&
          proof.launches.length === 0 &&
          (await outage())?.questionId === questionId &&
          questions.length === 1 &&
          alert?.detail.includes(path) === true,
        { questions, alert },
      );

      await proof.pushToMain(path, "version: [", "Add invalid repository config");
      await proof.checkPolicyBlocks();
      proof.expect(
        "an invalid file leaves the original outage open",
        (await outage())?.questionId === questionId,
      );

      await proof.pushToMain(path, "version: 1\n", "Fix repository config");
      await proof.checkPolicyBlocks();
      proof.expect(
        "the repair ends the outage and settles the question",
        (await outage()) === null &&
          !!questionId &&
          (await getQuestion(proof.store, questionId))?.status === "cancelled",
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
