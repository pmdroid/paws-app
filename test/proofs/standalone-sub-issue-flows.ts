import { listWorkItems } from "../../src/db";
import { startWorkFromIssue } from "../../src/work-start";
import { agentsYaml } from "../fixture-agents";
import { flowFile, issue } from "../issue-flow-world";
import { AGENTS, commitFile } from "./fixtures/standalone-agent";
import { itemOf, pressGo, runsOf, stepsOf, withFlowPaws } from "./fixtures/standalone-flow";
import { spaced, waitCalmly } from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

const FOLDER = ".paws/workflows";
const DONE = ["implement done", "closeout done", "pr done", "merge done"];

export default {
  covers: ["src/issue-flows/**", "src/work-start/**", "src/workflows/**", "src/follow-ups/**"],
  summary:
    "An issue starts together with its two sub-issues, and each has a workflow run of its own. The label of one sub-issue sends it to a flow that asks a person first. It waits alone, also after a restart of Paws, while the other one is merged. After the yes all three are merged and every run shows its four steps as done",
  files: {
    ".agents/paws.yaml": agentsYaml(AGENTS),
    [`${FOLDER}/default.yaml`]: flowFile("default"),
    [`${FOLDER}/ask-first.yaml`]: flowFile("ask-first"),
  },
  agent: () => [],
  run: (proof) =>
    withFlowPaws(proof, async ({ first, admin, restart, addComputer, waitForEnd }) => {
      const given = (key: string, title: string, labels: string[] = []) => ({
        ...issue(key, { owner: admin }),
        brief: { key, title, labels, description: `${title} in a file of its own.` },
      });
      const child = (key: string, title: string, labels?: string[]) => {
        const { issue: of, brief, repository } = given(key, title, labels);
        return { issue: of, brief, repository, closingLine: `Closes ${key}` };
      };
      const handed = await startWorkFromIssue(first.store, {
        ...given("ACME-1", "Count widgets"),
        children: [
          child("ACME-2", "Count widgets per shelf"),
          child("ACME-3", "Count widgets per aisle", ["ask first"]),
        ],
      });
      proof.expect("the parent starts", handed.kind === "started", handed);
      const ids = Object.fromEntries(
        (await listWorkItems(first.store)).map((item) => [item.issue!.key, item.id]),
      );
      const look = spaced(first.look);
      await waitCalmly(proof, "one sub-issue waits for a person", async () => {
        await look();
        return (await runsOf(first)).some(({ waitsForMe }) => waitsForMe);
      });
      const begun = await runsOf(first);
      const asked = begun.find(({ waitsForMe }) => waitsForMe)!;
      proof.expect(
        "each of the three has its own run, and only one waits for a person",
        begun.length === 3 && begun.filter(({ state }) => state === "waiting").length === 1,
        begun,
      );

      const second = await restart();
      let files = 0;
      await addComputer(second, () => commitFile(`widgets-${++files}.txt`));
      const lookAgain = spaced(second.look);
      await waitCalmly(
        proof,
        "the other sub-issue is merged",
        async () => {
          await lookAgain();
          return (await itemOf(second, ids["ACME-2"]!)).state === "merged";
        },
        150_000,
      );
      const states = {
        parent: (await itemOf(second, ids["ACME-1"]!)).state,
        waiting: (await itemOf(second, ids["ACME-3"]!)).state,
      };
      proof.expect(
        "the one that waits has not started, and the parent waits for it",
        Bun.deepEquals(states, { parent: "queued", waiting: "proposed" }) &&
          (await runsOf(second)).some(({ id, waitsForMe }) => id === asked.id && waitsForMe),
        states,
      );
      const pressed = await pressGo(second, asked.id);
      proof.expect("the decision is saved", pressed.kind === "saved", pressed.reason);
      await waitForEnd(second, Object.values(ids));
      const ended = await runsOf(second);
      const steps = await Promise.all(ended.map(({ id }) => stepsOf(second, id)));
      proof.expect(
        "the same three runs end with their own four steps done",
        ended.length === 3 &&
          begun.every(({ id }) => ended.some((run) => run.id === id)) &&
          steps.every((own) => DONE.every((step) => own.includes(step))),
        steps,
      );
      proof.expect("GitHub merged three pull requests", proof.github.merged.size === 3, [
        ...proof.github.merged,
      ]);
    }),
} satisfies Proof;
