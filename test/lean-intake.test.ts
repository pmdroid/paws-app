import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runAgent } from "../src/acp";
import { FakeClock, RunnerSlotsBusyError } from "../src/core";
import { JobLoop, OutboxDispatcher, getTaskMode, getWorkItem } from "../src/db";
import { type AgentLaunch } from "../src/loop";
import { writeAgentSettings } from "./fixture-agent-defaults";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { attachTestWork, testIssue, type TestWorkOrchestrator } from "./start-work";

type Launched = Parameters<AgentLaunch>[0];

async function setup(
  options: (launch: AgentLaunch) => Partial<Parameters<typeof attachTestWork>[0]>,
) {
  const { db, close } = await tempStore();
  const home = tempHome();
  const root = join(home, "paws");
  mkdirSync(root);
  const launches: Launched[] = [];
  const launch: AgentLaunch = (input) => {
    launches.push(input);
    const script = join(home, `${launches.length}.script.json`);
    writeFileSync(
      script,
      JSON.stringify({
        fast: "boolean",
        efforts: ["low", "medium", "high"],
        steps: [
          {
            type: "update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Answer." },
            },
          },
          { type: "end" },
        ],
      }),
    );
    return {
      command: process.execPath,
      args: [
        resolve(import.meta.dir, "../src/acp/testing/fake-agent.ts"),
        join(home, `${launches.length}.result.json`),
        script,
      ],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    };
  };
  const clock = new FakeClock(Date.now());
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const orchestrator: TestWorkOrchestrator = attachTestWork({
    store: db,
    jobs,
    outbox,
    clock,
    home,
    pawsRoot: root,
    issues: [testIssue("ENG-1", { title: "Explain the architecture", mode: "answer" })],
    ...options(launch),
  });
  return {
    db,
    root,
    home,
    clock,
    jobs,
    orchestrator,
    launches,
    close: async () => {
      await orchestrator.shutdown().catch(() => undefined);
      await outbox.idle();
      await close();
    },
  };
}

test("an answer turn keeps the implementer's effort and needs no other agent call", async () => {
  const f = await setup((launch) => ({ launch }));
  try {
    await writeAgentSettings(f.root, {
      defaults: {
        implementer: { agent: "claude", model: null, effort: "high" },
        reviewer: { agent: "codex", model: null },
      },
    });
    const { id } = await f.orchestrator.startIssue();
    expect((await getWorkItem(f.db, id))?.state).toBe("queued");
    expect(f.launches).toEqual([]);
    await f.jobs.tick();
    expect(f.launches.map(({ purpose, profile }) => ({ purpose, profile }))).toEqual([
      { purpose: "answer", profile: { agent: "claude", model: null, effort: "high" } },
    ]);
    const answered = JSON.parse(readFileSync(join(f.home, "1.result.json"), "utf8"));
    expect(answered.effortSelection).toMatchObject({ value: "high" });
    expect((await getWorkItem(f.db, id))?.state).toBe("completed");
  } finally {
    await f.close();
  }
});

test("answer work started while every runner slot is busy waits and answers once one is free", async () => {
  let busy = true;
  const f = await setup((launch) => {
    const remote = async (options: Parameters<typeof runAgent>[0]) => {
      if (busy) throw new RunnerSlotsBusyError();
      return runAgent({
        ...options,
        ...launch({
          purpose: "answer",
          role: options.role,
          profile: options.profile,
          itemId: options.itemId,
          worktree: options.worktreePath,
          prompt: options.prompt,
        }),
      });
    };
    return {
      launch: () => {
        throw new Error("Remote execution must not launch a local agent");
      },
      remoteExecution: {
        slotFree: async () => !busy,
        agentForSession: () => remote,
        agentForItem: () => remote,
      },
    };
  });
  try {
    const { id } = await f.orchestrator.startIssue();
    await f.jobs.tick();
    expect((await getWorkItem(f.db, id))?.state).toBe("recovering");
    expect(f.launches).toEqual([]);
    busy = false;
    for (let tick = 0; tick < 5 && (await getWorkItem(f.db, id))?.state !== "completed"; tick++) {
      f.clock.advance(60_000);
      await f.orchestrator.reconcileExecution();
      await f.jobs.tick();
    }
    expect((await getWorkItem(f.db, id))?.state).toBe("completed");
    expect(await getTaskMode(f.db, id)).toBe("answer");
    expect(f.launches.map(({ purpose }) => purpose)).toEqual(["answer"]);
  } finally {
    await f.close();
  }
}, 20_000);
