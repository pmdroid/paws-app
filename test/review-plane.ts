import {
  claimNextJobSteps,
  EXECUTION_ENDED_QUEUE,
  parkCloseoutSteps,
  wakeWaitingJobSteps,
} from "../src/db";
import { CloseoutWaiting, JOB_KIND } from "../src/core";
import { readRefusedTool, readRunnerCommand } from "../src/executions";
import { createAcpReviewer } from "../src/loop";
import { reviewTurns } from "../src/loop/review-commands";
import { RunnerResultSchema, type RunnerCommand } from "../src/runner-protocol";
import { BASE, HEAD, type workExecutionFixture } from "./work-execution-fixture";

export type Fixture = Awaited<ReturnType<typeof workExecutionFixture>>;
type Review = Extract<RunnerCommand, { type: "review" }>;
export type Look = { waits: readonly string[] } | { failed: string } | { found: string[] };
type Asked = {
  head?: string;
  round?: number;
  itemId?: string;
  policyDigest?: string;
  effort?: string;
};

export const LEASE_MS = 30_000;

/* Why: One control plane with its own Closeout. Two of them share the database and nothing else. */
export function reviewPlane(f: Fixture, name: string) {
  const runs = f.plane(name);
  const claim = (queue: string) =>
    f.db.run((q) =>
      claimNextJobSteps(q, {
        ...{ now: f.clock.now(), queues: [queue], leaseMs: LEASE_MS, workerId: name },
      }),
    );
  const turns = ({ head = HEAD }: Asked) =>
    reviewTurns(
      {
        store: f.db,
        now: () => f.clock.now(),
        async assertCurrent() {},
        async ready() {},
        equipment: async () => ({}),
        read: (at) => readRunnerCommand(f.db, runs, at),
        refusedTool: (execution) => readRefusedTool(f.db, runs.work, execution),
      },
      { itemId: f.item.id, branch: "paws/item", base: BASE, head, checkoutExclusions: [] },
    );
  async function look(asked: Asked = {}): Promise<Look> {
    const { head = HEAD, round = 1, itemId = "review", policyDigest = "p", effort } = asked;
    const reviewer = createAcpReviewer({
      ...{ pawsRoot: f.root, launch: () => ({}), reviewTurns: turns(asked) },
      profiles: async () => ({
        implementer: { agent: "codex", model: null },
        reviewer: { agent: "claude", model: "model", ...(effort ? { effort } : {}) },
      }),
    });
    try {
      const { findings } = await reviewer.review({
        ...{ worktree: f.root, taskId: "task", itemId, base: BASE, head, policyDigest, round },
        candidate: { session: "s", model: "m", provider: "p" },
      });
      return { found: findings.map(({ explanation }) => explanation) };
    } catch (error) {
      if (error instanceof CloseoutWaiting) return { waits: error.executions };
      return { failed: (error as Error).message };
    }
  }
  return {
    ...runs,
    look,
    turns,
    /* Why: The turn of Closeout's own job. It ends when a review isn't there yet. */
    async closeout(asked?: Asked, dies = false): Promise<Look | null> {
      const job = await claim(JOB_KIND.reverify);
      if (!job) return null;
      const came = await look(asked);
      if ("waits" in came && !dies)
        await f.db.transaction((q) =>
          parkCloseoutSteps(
            q,
            job,
            { itemId: f.item.id, executions: came.waits, runId: f.run.id },
            f.clock.now(),
          ),
        );
      return came;
    },
    async wake() {
      const job = await claim(EXECUTION_ENDED_QUEUE);
      const { execution } = job!.payload as { execution: string };
      return f.db.transaction((q) => wakeWaitingJobSteps(q, execution, f.clock.now()));
    },
    async sent(): Promise<Review> {
      const id = (await runs.pass())!;
      const row = await f.workOf(id);
      const command = (await f.commands(row?.runnerId)).find((c) => c.id === row?.commandId);
      if (command?.type !== "review")
        throw new Error(`No review was sent: ${JSON.stringify(await f.read(id))}`);
      return command;
    },
    async grant({ runnerId, runId, generation, id: commandId }: Review) {
      await runs.work.acknowledge(runnerId, commandId);
      const at = { runnerId, runId, generation };
      return { ...at, token: (await runs.work.issueGrant({ ...at, commandId })).token };
    },
    async answer(command: Review, more: Record<string, unknown> = {}) {
      await runs.results.submit({
        ...(await this.grant(command)),
        result: RunnerResultSchema.parse({
          ...{ executionId: "01KD0000000000000000000000", commandId: command.id, role: "reviewer" },
          ...{ stopReason: "end_turn", timedOut: false, cancelled: false, authRequired: false },
          ...{ agentExited: true, account: command.account, reviewText: "[]" },
          identity: { session: "reviewer", model: "model", provider: "fixture" },
          tokens: 1200,
          ...more,
        }),
      });
    },
  };
}
