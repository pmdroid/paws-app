import { expect, test } from "bun:test";
import { runImplementStage } from "../src/loop/implement-stage";
import { installStage } from "../src/loop/stage-context";
import { implementPrompt, implementStage, type ImplementerTurn } from "../src/plugins";
import { attempt, stage, stageFixture } from "./stage-fixture";

const task = {
  identifier: "WEB-1",
  title: "Sort widgets",
  brief: "Sort by size.",
  handoff: "Closeout found a problem.",
  arrived: "A teammate pushed a commit.",
  pullRequestTemplate: "\n\n## Pull request description\n\nUse the template.",
};
const finished = async (): Promise<ImplementerTurn> => ({ ended: "finished" });

test("the implement stage writes the prompt, runs one turn and hands its result back", async () => {
  const prompts: string[] = [];
  const result = { stopReason: "end_turn" };
  expect(
    await runImplementStage(task, {
      async run(prompt) {
        prompts.push(prompt);
        return result;
      },
      ended: finished,
    }),
  ).toBe(result);
  expect(prompts).toEqual([implementPrompt(task)]);
  expect(prompts[0]).toContain("proposed follow-up in Paws");
  expect(prompts[0]).not.toContain("files and delegates");
  expect(prompts[0]).toStartWith(
    "A teammate pushed a commit.\n\nCloseout found a problem.\n\nImplement WEB-1: Sort widgets.\nSort by size.\nWork only in this repository.\n",
  );
  expect(prompts[0]).toEndWith(
    "Paws commits anything you leave uncommitted when you finish.\n\n## Pull request description\n\nUse the template.",
  );
});

test("a stopped turn and a turn that asked still hand their result back", async () => {
  for (const ended of [
    { ended: "stopped", code: "timeout" },
    { ended: "asked", question: { body: "Which size?" } },
  ] as const)
    expect(
      await runImplementStage(task, { run: async () => ended.ended, ended: async () => ended }),
    ).toBe(ended.ended);
});

test("the loop gets the turn's own error", async () => {
  const fault = new Error("no runner is free");
  const failed = runImplementStage(task, { run: () => Promise.reject(fault), ended: finished });
  expect(await failed.catch((error) => error)).toBe(fault);
});

test("a stage can't skip the turn, run it twice or call a stopped turn finished", async () => {
  const pass = { kind: "pass", evidence: [] } as const;
  const run = (body: typeof implementStage.run) =>
    runImplementStage(
      task,
      { run: async () => "result", ended: async () => ({ ended: "stopped", code: "timeout" }) },
      { run: body },
    );
  expect(run(async () => pass)).rejects.toThrow("returned without a turn");
  expect(
    run(async (_, context) => {
      await context.runImplementer("one");
      return pass;
    }),
  ).rejects.toThrow("returned pass for a turn that stopped");
  expect(
    run(async (_, context) => {
      await context.runImplementer("one");
      await context.runImplementer("two");
      return pass;
    }),
  ).rejects.toThrow("already ran its turn");
});

test("no other stage gets the implementer", async () => {
  const other = installStage(
    stage(["runImplementer"], async () => ({ kind: "pass", evidence: [] })),
    {},
  );
  expect(other(attempt, stageFixture().host)).rejects.toThrow("cannot use runImplementer");
});
