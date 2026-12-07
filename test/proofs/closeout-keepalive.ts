import { createCloseoutGate } from "../../src/closeout";
import { FakeClock } from "../../src/core";
import { listOutbox } from "../../src/db";
import type { LinearSessionDetail } from "../../src/config";
import type { Proof } from "./harness";
import mainMoved from "./main-moved";

const MINUTE = 60_000;
const clock = new FakeClock(Date.now() + MINUTE);
let detail: LinearSessionDetail = "standard";
let writes = 0;
let onCheck: (at: number) => Promise<void>;

export default {
  covers: ["src/loop/session-progress.ts", "src/loop/activity-policy.ts", "src/loop/dispatch.ts"],
  summary:
    "Linear names the running Closeout check and receives ephemeral updates after a PR opens.",
  ciPending: true,
  clock,
  linearSessionDetail: () => detail,
  agent: (input) =>
    mainMoved
      .agent(input)
      .map((step) =>
        step.type === "fs_write" ? { ...step, content: `${12 + writes++}\n` } : step,
      ),
  closeoutGate(options) {
    const progress = options.progress!;
    return createCloseoutGate({
      ...options,
      progress: {
        ...progress,
        async step(identity, step) {
          if (step.id !== "test" || step.state !== "running") return progress.step(identity, step);
          const at = clock.now();
          await progress.step(identity, {
            ...step,
            startedAt: at,
            testSelection: { mode: "selected", reasons: [], selected: 716, base: identity.base },
          });
          await onCheck(at);
        },
      },
    });
  },
  async run(proof) {
    const interval = globalThis.setInterval;
    let tick: (() => void) | undefined;
    globalThis.setInterval = ((handler: () => void, delay?: number) => {
      if (delay === 10 * MINUTE) tick = handler;
      return interval(handler, delay);
    }) as typeof setInterval;
    const lines = () =>
      proof.linear.progress.filter((row) =>
        /^(Closeout is running `test`|test still running)/.test(row.body),
      );
    onCheck = async () => {
      clock.advance(4 * MINUTE);
      tick?.();
      await proof.flushLinear();
    };
    try {
      await proof.delegate();
      const opened = await proof.waitFor("the pull request response", () =>
        proof.linear.progress.some((row) => row.kind === "response"),
      );
      proof.expect(
        "a check that finishes in four minutes posts no keepalive",
        opened && lines().length === 0,
        lines(),
      );
      if (!opened) return;

      let exercised = false;
      tick = undefined;
      onCheck = async (at) => {
        exercised = true;
        const start = new Date(at).toISOString().slice(11, 16);
        const label = `Closeout: test running since ${start} UTC`;
        const inPlan = () =>
          proof.linear.sessionUpdates.some((row) =>
            row.plan?.some((step) => step.content === label && step.status === "inProgress"),
          );
        clock.advance(10 * MINUTE);
        tick?.();
        await proof.flushLinear();
        proof.expect("the plan names the active check and its UTC start time", inPlan(), label);
        proof.expect(
          "one ephemeral line at ten minutes after the PR response",
          lines().length === 1 &&
            lines()[0]?.ephemeral === true &&
            lines()[0]?.body === "Closeout is running `test` (716 files), 10 min so far.",
          lines(),
        );

        detail = "detailed";
        clock.advance(10 * MINUTE);
        tick?.();
        await proof.flushLinear();
        clock.advance(2 * MINUTE);
        proof.expect(
          "two ephemeral lines by minute 22 at standard and detailed",
          lines().length === 2 &&
            lines()[1]?.ephemeral === true &&
            lines()[1]?.body === "Closeout is running `test` (716 files), 20 min so far.",
          lines(),
        );

        detail = "quiet";
        clock.advance(8 * MINUTE);
        tick?.();
        await proof.flushLinear();
        const processed = (await listOutbox(proof.store)).some(
          (row) =>
            row.status === "sent" &&
            (row.payload as { body?: string }).body?.includes("30 min so far"),
        );
        proof.expect(
          "quiet suppresses the due keepalive",
          processed && lines().length === 2,
          lines(),
        );
      };
      await proof.answerInLinear("Update the widget count again.");
      proof.expect(
        "the check runs again after the pull request",
        await proof.waitFor("second check", () => exercised),
      );
    } finally {
      globalThis.setInterval = interval;
    }
  },
} satisfies Proof;
