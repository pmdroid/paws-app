import { runAgent } from "../../src/acp";
import { accrueAwake, configureWorkItem } from "../../src/db";
import { cloneRunnerPg } from "../e2e-harness";
import type { Proof } from "./harness";

const minute = 60_000;
const wallTime = Date.now();
let mono = 0;
const clock = { now: () => wallTime, mono: () => mono };
const check = {
  head: "candidate",
  id: "test",
  kind: "command",
  command: "bun test",
  attempt: 1,
  maxAttempts: 3,
};

export default {
  covers: ["src/db/agent-closeout.ts", "src/db/items.ts", "src/loop/orchestrator.ts"],
  summary: "A 200-minute in-turn check leaves the implementation budget available for agent work.",
  clock,
  remoteExecution: (db) => ({
    agentForSession: () => runAgent,
    agentForItem: (itemId) =>
      cloneRunnerPg(
        { owner: "acme", repo: "widgets" },
        async (options) => {
          if (options.prepareOnly || !options.closeoutProgress || options.checksCommand)
            return runAgent(options);
          await configureWorkItem(db, itemId, { limits: { implementation: 180 * minute } });
          mono += 10 * minute;
          await options.closeoutProgress.record({ type: "started", ...check });
          mono += 200 * minute;
          await options.closeoutProgress.record({
            type: "finished",
            ...check,
            state: "passed",
            exitCode: 0,
            timedOut: false,
            durationMs: 200 * minute,
            stdout: "",
            stderr: "",
            truncated: false,
          });
          mono += 170 * minute;
          await accrueAwake(db, itemId, mono, wallTime);
          return runAgent(options);
        },
        db,
      ),
  }),
  agent: () => [],
  async run(proof) {
    await proof.delegate();
    await proof.waitFor("the limit question", () => !!proof.linear.questions[0]);
    const [question] = proof.linear.questions;
    const breakdown = "Counted: implementation 3 h. Not counted: Closeout 3 h 20 min.";
    proof.expect(
      "Linear asks once and reports both totals",
      proof.linear.questions.length === 1 && !!question?.body.includes(breakdown),
      question?.body,
    );
  },
} satisfies Proof;
