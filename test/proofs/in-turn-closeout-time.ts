import { runAgent } from "../../src/acp";
import { accrueAwake, bindInstance, configureWorkItem, type CapOutcome } from "../../src/db";
import { cloneRunnerPg } from "../e2e-harness";
import type { Proof } from "./harness";

const minute = 60_000;
let wallTime = Date.now();
let mono = 0;
let continuing = false;
let resumed: CapOutcome | undefined;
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
  summary:
    "In-turn Closeout leaves the implementation budget intact, and Continue survives a process handoff.",
  clock: { now: () => wallTime, mono: () => mono },
  remoteExecution: (db) => ({
    agentForSession: () => runAgent,
    agentForItem: (itemId) =>
      cloneRunnerPg(
        { owner: "acme", repo: "widgets" },
        async (options) => {
          if (options.prepareOnly || !options.closeoutProgress || options.checksCommand)
            return runAgent(options);
          if (continuing) {
            bindInstance(db, "web");
            await accrueAwake(db, itemId, mono, wallTime, undefined, true);
            bindInstance(db, "worker");
            mono += 226 * minute;
            wallTime += 5_000;
            resumed = await accrueAwake(db, itemId, mono, wallTime, undefined, true);
            return runAgent(options);
          }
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
    continuing = true;
    await proof.answerInLinear("Continue");
    const didResume = await proof.waitFor(
      "the worker accrues on the resumed turn",
      () => !!resumed,
    );
    const limitQuestions = proof.linear.questions.filter((q) => q.body.includes("reached its"));
    proof.expect(
      "The resumed implementation spends five seconds without reopening the time-limit question",
      didResume &&
        resumed?.item.implementMs === 5_000 &&
        !resumed.asked &&
        limitQuestions.length === 1,
      {
        spent: resumed?.item.implementMs,
        asked: resumed?.asked ?? false,
        limitQuestions: limitQuestions.length,
      },
    );
  },
} satisfies Proof;
