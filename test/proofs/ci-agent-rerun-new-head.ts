import { join } from "node:path";
import { listCiReruns, listWorkItems } from "../../src/db";
import rerun, { startWithFailedCi } from "./ci-agent-rerun";
import type { Proof } from "./harness";

export default {
  ...rerun,
  summary: "After rerunning CI, the agent commits a fix. Closeout verifies the new head.",
  agent(input) {
    const steps = rerun.agent(input);
    return steps[0]?.type === "host_tool"
      ? [steps[0], { type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "13\n" }]
      : steps;
  },
  async run(proof) {
    const reruns = await startWithFailedCi(proof);
    const queued = await proof.waitFor(
      "Closeout accepts the fix",
      async () => reruns() === 2 && (await proof.itemState()) === "merge_queue",
    );
    const [item] = await listWorkItems(proof.store);
    const agent = (await listCiReruns(proof.store, item!.id)).find((row) => row.source === "agent");
    const transitions = await proof.transitions();
    proof.expect(
      "Closeout verified a new head after the agent reran CI on the old head",
      queued &&
        agent !== undefined &&
        item!.acceptedHead !== agent.head &&
        transitions.at(-1)?.from === "verifying" &&
        transitions.at(-1)?.event === "closeout_accepted" &&
        transitions.filter((row) => row.to === "verifying").length === 2 &&
        (await proof.questions()).length === 0,
      { accepted: item!.acceptedHead, agent, transitions },
    );
  },
} satisfies Proof;
