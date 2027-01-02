import { agentsYaml } from "../fixture-agents";
import { flowFile } from "../issue-flow-world";
import { AGENTS } from "./fixtures/standalone-agent";
import { itemOf, pressGo, runsOf, stepsOf, withFlowPaws } from "./fixtures/standalone-flow";
import { spaced, waitCalmly } from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

export default {
  covers: ["src/work-start/**", "src/issue-flows/**", "src/workflows/**"],
  summary:
    "Paws has no tracker. Work from the New work form takes the configuration repository's default.yaml, which asks a person first. The work waits, also after a restart of Paws. After the yes the agent works, Closeout passes, the pull request is merged and the run shows all four steps as done",
  files: {
    ".agents/paws.yaml": agentsYaml(AGENTS),
    ".paws/workflows/default.yaml": flowFile("ask-first").replace(
      /\n {4}with: \{ label: [^}]+\}/,
      "",
    ),
  },
  agent: () => [],
  run: (proof) =>
    withFlowPaws(proof, async ({ first, restart, addComputer, waitForEnd }) => {
      const { itemId, waits } = await first.send("/api/work", {
        ...{ clientToken: "first", title: "Count widgets per shelf", acceptanceCriteria: "" },
        brief: "Write the shelf count to widgets.txt.",
        ...{ repository: "acme/widgets", proposedPriority: "normal" },
      });
      const look = spaced(first.look);
      await waitCalmly(proof, "somebody has to decide", async () => {
        await look();
        return (await runsOf(first)).some(({ waitsForMe }) => waitsForMe);
      });
      const [asked, ...more] = await runsOf(first);
      proof.expect(
        "the form says that the work waits and links to its one run",
        waits?.path === `/dashboard/workflows/runs/${asked!.id}` && more.length === 0,
        { waits, asked, more },
      );

      const second = await restart();
      await addComputer(second);
      const waiting = { item: await itemOf(second, itemId), runs: await runsOf(second) };
      proof.expect(
        "after a restart no agent has started and the same run still asks",
        waiting.item.state === "proposed" &&
          waiting.item.currentRunId === null &&
          waiting.runs.length === 1 &&
          waiting.runs[0]!.id === asked!.id &&
          waiting.runs[0]!.waitsForMe,
        { state: waiting.item.state, runs: waiting.runs },
      );
      const pressed = await pressGo(second, asked!.id);
      proof.expect("the decision is saved", pressed.kind === "saved", pressed.reason);
      await waitForEnd(second, [itemId]);
      const steps = await stepsOf(second, asked!.id);
      proof.expect(
        "the same run ends with the decision and its four steps done",
        (await runsOf(second)).length === 1 &&
          Bun.deepEquals(steps, [
            "go done",
            "implement done",
            "closeout done",
            "pr done",
            "merge done",
          ]),
        steps,
      );
      proof.expect(
        "GitHub merged one pull request with the agent's file",
        proof.github.merged.size === 1 && (await proof.originMainFiles()).includes("widgets.txt"),
        [...proof.github.merged],
      );
    }),
} satisfies Proof;
