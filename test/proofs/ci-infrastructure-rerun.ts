import { listCiReruns, listWorkItems } from "../../src/db";
import rerun, { failRerun, startWithFailedCi, waitingForCi } from "./ci-agent-rerun";
import mainMoved from "./main-moved";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/merge/{advance,ci-rerun}.ts",
    "packages/plugin-github/src/github/{ci-result,readiness}.ts",
    "src/db/ci-reruns.ts",
  ],
  summary:
    "CI that fails while initializing containers is re-run twice on the same head without an agent turn. The third failure restarts the agent.",
  ciPending: true,
  clock: rerun.clock,
  agent: mainMoved.agent,
  async run(proof) {
    const reruns = await startWithFailedCi(proof, [
      { name: "Set up job", conclusion: "success" },
      { name: "Initialize containers", conclusion: "failure" },
    ]);
    const second = await proof.waitFor(
      "the lane re-runs CI a second time",
      async () => reruns() === 2 && (await waitingForCi(proof)),
    );
    proof.expect(
      "two infrastructure re-runs ran without an agent turn",
      second && proof.launches.length === 1,
      proof.launches.map((launch) => launch.purpose),
    );
    await failRerun(proof, "infrastructure-rerun-2-failed");
    const restarted = await proof.waitFor("the agent restarts", () => proof.launches.length === 2);
    const [item] = await listWorkItems(proof.store);
    const records = await listCiReruns(proof.store, item!.id);
    proof.expect(
      "the third failure on the head restarts the agent after two infrastructure re-runs",
      restarted &&
        reruns() === 2 &&
        records.length === 2 &&
        records.every((row) => row.source === "infrastructure" && row.head === item!.acceptedHead),
      records,
    );
  },
} satisfies Proof;
