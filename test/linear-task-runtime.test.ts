import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { FakeStep } from "../src/acp/testing/script";
import { systemClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyLinearCommand,
  getTaskMode,
  getWorkItem,
  listWorkItems,
  sessionMirrorEventsSteps,
  type Db,
} from "../src/db";
import { type AgentLaunch } from "../src/loop";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { answerPg } from "./questions";
import { seed } from "./pglite-fixtures";
import { attachTestWork, postedTexts, TEST_STARTER, testIssue } from "./start-work";
import { waitFor } from "./wait-for";

type Mode = "answer" | "artifact";

const ANSWER = "Complete public answer. ".repeat(500);
const PUBLISH: FakeStep[] = [
  { type: "fs_write", path: "deliverable.txt", content: "Requested deliverable" },
  {
    type: "publish_artifact",
    path: "deliverable.txt",
    displayName: "deliverable.txt",
    mimeType: "text/plain",
  },
];
const PLAN: FakeStep = {
  type: "update",
  update: {
    sessionUpdate: "plan",
    entries: [
      { content: "Read the reference", status: "completed", priority: "medium" },
      { content: "Prepare the requested result", status: "in_progress", priority: "high" },
    ],
  },
};

async function setup(mode: Mode, steps: readonly FakeStep[] = mode === "artifact" ? PUBLISH : []) {
  const { db, close } = await tempStore();
  const home = tempHome();
  const root = join(home, "paws");
  mkdirSync(root);
  await seed(db, (q) =>
    q.orm.insert(q.t.sessionMirrorProvider).values({ provider: "tracker", updatedAt: 1 }),
  );
  const launches: string[] = [];
  const launch: AgentLaunch = (input) => {
    launches.push(input.purpose);
    const script = join(home, "script.json");
    const said = { type: "text" as const, text: ANSWER };
    writeFileSync(
      script,
      JSON.stringify({
        steps: [
          ...steps,
          { type: "fs_write", path: "forbidden.txt", content: "denied" },
          { type: "update", update: { sessionUpdate: "agent_message_chunk", content: said } },
          { type: "end" },
        ],
      }),
    );
    return {
      command: process.execPath,
      args: [
        resolve(import.meta.dir, "../src/acp/testing/fake-agent.ts"),
        join(home, "trace.json"),
        script,
      ],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
      cancelGraceMs: 250,
    };
  };
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachTestWork({
    store: db,
    jobs,
    outbox,
    pawsRoot: root,
    home,
    launch,
    publicUrl: "https://paws.example",
    workFiles: { root: join(home, "work-files"), secrets: async () => false },
    issues: [testIssue("ENG-1", { title: "Explain the architecture", mode })],
  });
  const mirrored = async (sessionId: string, kind: "plan" | "summary") =>
    (await db.run((q) => sessionMirrorEventsSteps(q, sessionId)))
      .filter((event) => event.kind === kind)
      .map((event) => event.payload as { body?: string; steps?: unknown });
  return {
    db,
    root,
    launches,
    jobs,
    outbox,
    orchestrator,
    mirrored,
    trace: () => JSON.parse(readFileSync(join(home, "trace.json"), "utf8")),
    state: async (id: string) => (await getWorkItem(db, id))?.state,
    close: async () => {
      await orchestrator.shutdown();
      await outbox.idle();
      await close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const responses = async (db: Db) => (await postedTexts(db, "response")).map(({ body }) => body);

test("an answer completes once without Git, a written file or a second run", async () => {
  const f = await setup("answer");
  try {
    const { id } = await f.orchestrator.startIssue();
    expect(await getTaskMode(f.db, id)).toBe("answer");
    expect(f.launches).toEqual([]);
    await f.jobs.tick();
    expect(await f.state(id)).toBe("completed");
    expect(f.launches).toEqual(["answer"]);
    expect(await responses(f.db)).toEqual([ANSWER.trim()]);
    for (const directory of ["worktrees", "mirrors"])
      expect(existsSync(join(f.root, directory))).toBe(false);
    expect(f.trace().fs[0].ok).toBe(false);
    expect((await getWorkItem(f.db, id))?.checkpoint?.wipCommit).toBeUndefined();
    await f.orchestrator.startIssue();
    await f.jobs.tick();
    expect(f.launches).toEqual(["answer"]);
    expect(await f.state(id)).toBe("completed");
    expect(await listWorkItems(f.db)).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("ask_team while the session waits on another question queues the agent's question", async () => {
  const f = await setup("answer", [{ type: "ask_team", question: "Which screenshot?" }]);
  try {
    const { id, sessionId } = await f.orchestrator.startIssue();
    await seed(f.db, (q) =>
      q.orm.insert(q.t.question).values({
        id: "waiting",
        itemId: "other",
        sessionId,
        kind: "runner-wait",
        body: "Move or keep waiting?",
        status: "open",
        createdAt: 1,
      }),
    );
    await f.jobs.tick();
    expect(await f.state(id)).toBe("awaiting_input");
    const asked = () =>
      f.db.run((q) => q.one(q.orm.select().from(q.t.question).where(eq(q.t.question.itemId, id))));
    expect(await asked()).toMatchObject({
      kind: "agent",
      status: "queued",
      body: "Which screenshot?",
    });
    await answerPg(f.db, {
      sessionId,
      deliveryId: "keep-waiting",
      body: "Keep waiting",
      answeredBy: TEST_STARTER,
    });
    expect((await asked())?.status).toBe("open");
  } finally {
    await f.close();
  }
});

test.each([true, false])(
  "file work finishes only when it published a file: %s",
  async (published) => {
    const f = await setup("artifact", published ? PUBLISH : []);
    try {
      const { id } = await f.orchestrator.startIssue();
      await f.jobs.tick();
      expect(f.launches).toEqual(["artifact"]);
      expect(existsSync(join(f.root, "worktrees"))).toBe(false);
      if (published) {
        expect(await f.state(id)).toBe("completed");
        const [response, ...others] = await responses(f.db);
        expect(others).toEqual([]);
        expect(response).toContain(ANSWER.trim());
        expect(response).toMatch(/- \[deliverable\.txt\]\(<https:\/\/paws\.example\/[^>]+>\)/);
      } else {
        expect(await f.state(id)).toBe("failed");
        expect(await responses(f.db)).toEqual([]);
        expect((await postedTexts(f.db, "error")).map(({ body }) => body).join("\n")).toContain(
          "The agent published no file, so this work isn't finished.",
        );
      }
    } finally {
      await f.close();
    }
  },
);

test.each(["answer", "artifact"] as const)(
  "%s work shows the agent's plan, without code steps, and its completion",
  async (mode) => {
    const f = await setup(mode, [...(mode === "artifact" ? PUBLISH : []), PLAN]);
    try {
      const { id, sessionId } = await f.orchestrator.startIssue();
      await f.jobs.tick();
      expect(await f.state(id)).toBe("completed");
      const plans = (await f.mirrored(sessionId, "plan")).map(({ steps }) => steps);
      expect(plans.at(-1)).toEqual([
        { content: "Read the reference", status: "completed" },
        { content: "Prepare the requested result", status: "completed" },
      ]);
      expect(JSON.stringify(plans)).not.toMatch(/pull request|Merge|Verify changes/);
      expect((await f.mirrored(sessionId, "summary")).at(-1)?.body).toBe("ENG-1: completed");
    } finally {
      await f.close();
    }
  },
);

test("a stop during an answer ends the work, keeps its plan open and posts no answer", async () => {
  const f = await setup("answer", [PLAN, { type: "hang" }]);
  try {
    const { id, sessionId } = await f.orchestrator.startIssue();
    const running = f.jobs.tick();
    await waitFor(async () => (await f.mirrored(sessionId, "plan")).length > 0, {
      timeoutMs: 15_000,
    });
    await applyLinearCommand(
      f.db,
      { type: "stop", source: "dashboard", itemId: id, requestedAt: Date.now() },
      Date.now(),
    );
    await f.orchestrator.interruptItem(id);
    await running;
    expect(await f.state(id)).toBe("cancelled");
    expect((await responses(f.db)).join("\n")).not.toContain("Complete public answer.");
    expect((await f.mirrored(sessionId, "plan")).at(-1)?.steps).toContainEqual({
      content: "Prepare the requested result",
      status: "inProgress",
    });
    expect(JSON.stringify(await f.mirrored(sessionId, "summary"))).not.toContain("completed");
  } finally {
    await f.close();
  }
}, 30_000);

const TOOL = "private-tool-identifier";
const outputs: Record<string, SessionUpdate[]> = {
  raw: [
    {
      sessionUpdate: "tool_call_update",
      toolCallId: TOOL,
      status: "completed",
      rawOutput: { stdout: "Output verified", exitCode: 0 },
    },
  ],
  ...Object.fromEntries(
    ["terminal_output", "terminal_output_delta"].map((format) => [
      format,
      [
        ...["Output ", "verified"].map((data) => ({
          sessionUpdate: "tool_call_update" as const,
          toolCallId: TOOL,
          _meta: { [format]: { terminal_id: "terminal", data } },
        })),
        { sessionUpdate: "tool_call_update" as const, toolCallId: TOOL, status: "completed" },
      ],
    ]),
  ),
};

test.each([
  ["answer", "raw"],
  ["artifact", "raw"],
  ["answer", "terminal_output"],
  ["artifact", "terminal_output_delta"],
] as const)(
  "%s ACP %s tool details stay out of the posts while the answer still arrives",
  async (mode, format) => {
    const updates: SessionUpdate[] = [
      {
        sessionUpdate: "tool_call",
        toolCallId: TOOL,
        kind: "execute",
        title: "Check the requested output",
        status: "in_progress",
        rawInput: { command: "bun test output.test.ts", token: "must-not-be-published" },
      },
      ...outputs[format]!,
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Private reasoning must not be posted" },
      },
    ];
    const f = await setup(mode, [
      ...(mode === "artifact" ? PUBLISH : []),
      ...updates.map((update): FakeStep => ({ type: "update", update, delayMs: 30 })),
    ]);
    try {
      const { id } = await f.orchestrator.startIssue();
      await f.jobs.tick();
      expect(await f.state(id)).toBe("completed");
      const posted = JSON.stringify(await postedTexts(f.db));
      for (const hidden of [
        "Output verified",
        "must-not-be-published",
        "Private reasoning",
        "Check the requested output",
      ])
        expect(posted).not.toContain(hidden);
      expect((await responses(f.db)).at(-1)).toContain(ANSWER.trim());
    } finally {
      await f.close();
    }
  },
);
