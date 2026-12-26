import { expect, spyOn, test } from "bun:test";
import { DEFAULT_RUN_TIMEOUT_MS, type RunAgentOptions } from "../acp";
import { RetryableRunnerError, runWithFailover } from "./failover";

function fixture() {
  const root = ".";
  const input: RunAgentOptions = {
    itemId: "not-an-item",
    runId: "not-a-run",
    worktreePath: root,
    pawsRoot: root,
    role: "implementer",
    profile: { agent: "codex", model: null },
    prompt: "Classify this request",
    readOnly: true,
    checkpoint: false,
  };
  return { input };
}

test("Human continuation time does not exhaust the remote execution retry budget", async () => {
  let attempts = 0;
  let time = 0;
  using clock = spyOn(performance, "now").mockImplementation(() => time);
  const result = await runWithFailover(
    {
      ...fixture().input,
      timeoutMs: 100,
      askTeam: {
        async ask() {
          time += 150;
          return { answer: "Keep the existing artifact" };
        },
      },
    },
    async (input) => {
      if (++attempts === 1) throw new RetryableRunnerError("first", "Interrupted", undefined, true);
      if (attempts === 2) throw new RetryableRunnerError("second", "Quota exhausted");
      expect(input.prompt).toContain("Keep the existing artifact");
      expect(input.timeoutMs).toBe(100);
      return {
        role: "implementer",
        stopReason: "end_turn",
        cancelled: false,
        timedOut: false,
        authRequired: false,
        agentExited: true,
        transcriptPath: "unused",
      };
    },
    async () => {},
  );
  expect(attempts).toBe(3);
  expect(clock).toHaveBeenCalled();
  expect(result.stopReason).toBe("end_turn");
});

test("A remote run without a timeout gets the item's awake budget, not 45 minutes", async () => {
  const { timeoutMs, ...input } = fixture().input;
  let granted = 0;
  await runWithFailover(
    input,
    async (attempt) => {
      granted = attempt.timeoutMs ?? 0;
      return {
        role: "implementer",
        stopReason: "end_turn",
        cancelled: false,
        timedOut: false,
        authRequired: false,
        agentExited: true,
        transcriptPath: "unused",
      };
    },
    async () => {},
  );
  expect(timeoutMs).toBeUndefined();
  expect(granted).toBeGreaterThan(DEFAULT_RUN_TIMEOUT_MS - 1000);
});
