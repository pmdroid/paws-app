import { listWorkItems } from "../../src/db";
import { startWorkFromIssue } from "../../src/work-start";
import { agentsYaml } from "../fixture-agents";
import { flowFile, issue } from "../issue-flow-world";
import { AGENTS } from "./fixtures/standalone-agent";
import { itemOf, pageOf, pressGo, runsOf, stepsOf, withFlowPaws } from "./fixtures/standalone-flow";
import { spaced, waitCalmly } from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

const FOLDER = ".paws/workflows";
const LABEL = "ask first";

export default {
  covers: ["src/issue-flows/**", "src/workflows/**", "src/executions/**", "src/configuration/**"],
  summary:
    "A label sends an issue to a flow where a person decides before the agent starts. The work waits, also after a restart of Paws. Once an admin starts it on the Workflows page, the agent works, Closeout passes and the pull request is merged",
  files: {
    ".agents/paws.yaml": agentsYaml(AGENTS),
    [`${FOLDER}/default.yaml`]: flowFile("default"),
    [`${FOLDER}/ask-first.yaml`]: flowFile("ask-first"),
  },
  agent: () => [],
  run: (proof) =>
    withFlowPaws(proof, async ({ first, admin, files, restart, addComputer, waitForEnd }) => {
      proof.expect(
        "the files of the documentation are right and take issues",
        files.length === 2 && files.every(({ runs }) => runs),
        files,
      );
      const handed = await startWorkFromIssue(first.store, {
        ...issue("ACME-1", { owner: admin }),
        brief: {
          ...{ key: "ACME-1", title: "Count widgets per shelf", labels: [LABEL] },
          description: "Write the shelf count to widgets.txt.",
        },
      });
      proof.expect("the issue takes the flow of its label", handed.kind === "waits", handed);
      const itemId = (await listWorkItems(first.store))[0]!.id;
      const look = spaced(first.look);
      await waitCalmly(proof, "somebody has to decide", async () => {
        await look();
        return (await runsOf(first)).some(({ waitsForMe }) => waitsForMe);
      });
      const asked = { run: (await runsOf(first))[0]!, item: await itemOf(first, itemId) };
      proof.expect(
        "the work waits for a person and has no run of an agent",
        asked.item.currentRunId === null && asked.run.state === "waiting",
        { state: asked.item.state, run: asked.run },
      );

      const second = await restart();
      const { asks } = await pageOf(second, asked.run.id);
      await addComputer(second);
      proof.expect(
        "after a restart it still asks the same",
        asks.length === 1 &&
          asks[0]!.buttons.length === 2 &&
          (await itemOf(second, itemId)).currentRunId === null,
        asks,
      );
      const pressed = await pressGo(second, asked.run.id);
      proof.expect("the decision is saved", pressed.kind === "saved", pressed.reason);
      await waitForEnd(second, [itemId]);
      const [run, ...others] = await runsOf(second);
      proof.expect("the one flow is done", run!.state === "done" && others.length === 0, {
        run,
        steps: await stepsOf(second, run!.id),
      });
      proof.expect(
        "GitHub merged one pull request with the agent's file",
        proof.github.merged.size === 1 && (await proof.originMainFiles()).includes("widgets.txt"),
        [...proof.github.merged],
      );
    }),
} satisfies Proof;
