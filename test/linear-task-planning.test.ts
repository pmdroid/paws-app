import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  advanceLinearSessionGeneration,
  ensureLinearSession,
  getTaskClassification,
  resolveTaskClassificationSteps,
  saveTaskClassification,
} from "../src/db";
import { runAgent } from "../src/acp";
import { createTaskPlanner, type AgentLaunch } from "../src/loop";
import { tempHome, withHomeStore } from "./helpers";
import { tempStore } from "./pglite";

async function fixture(remote: boolean) {
  const { db, close } = await tempStore();
  const home = tempHome();
  const pawsRoot = join(home, "paws");
  mkdirSync(pawsRoot);
  await ensureLinearSession(db, { sessionId: "session" });
  const traces: string[] = [];
  const launch: AgentLaunch = () => {
    const first = traces.length === 0;
    const script = join(home, `${traces.length}.script.json`);
    const trace = join(home, `${traces.length}.result.json`);
    traces.push(trace);
    writeFileSync(
      script,
      JSON.stringify({
        steps: first
          ? [{ type: "hang" }]
          : [
              {
                type: "update",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: '{"mode":"answer"}' },
                },
              },
              { type: "end" },
            ],
      }),
    );
    return {
      command: process.execPath,
      args: [resolve(import.meta.dir, "../src/acp/testing/fake-agent.ts"), trace, script],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    };
  };
  const planner = createTaskPlanner({
    store: db,
    home,
    pawsRoot,
    launch: remote
      ? () => {
          throw new Error("Local helper launch is forbidden");
        }
      : launch,
    agentForSession: remote
      ? (sessionId) => {
          expect(sessionId).toBe("session");
          return (options) =>
            runAgent({
              ...options,
              ...launch({
                role: options.role,
                profile: options.profile,
                purpose: "classify",
                itemId: options.itemId,
                worktree: options.worktreePath,
                prompt: options.prompt,
              }),
            });
        }
      : undefined,
    profile: () => ({ agent: "codex", model: null }),
  });
  const plan = (taskKey: string) =>
    planner.plan({ taskKey, sessionId: "session", request: async () => "Explain the code." });
  const waitForFirst = async () => {
    for (let i = 0; i < 1000; i++) {
      try {
        if (JSON.parse(readFileSync(traces[0]!, "utf8")).methods.includes("session/prompt")) return;
      } catch {}
      await Bun.sleep(1);
    }
    throw new Error("The classifier did not start");
  };
  return { db, close, planner, traces, plan, waitForFirst };
}

test.each([false, true])(
  "replacement planning joins one classifier and reuses its result with remote=%s",
  async (remote) => {
    const f = await fixture(remote);
    try {
      const first = f.plan("first").catch((error: unknown) => error);
      await f.waitForFirst();
      await advanceLinearSessionGeneration(f.db, "session");
      expect(await Promise.all([f.plan("replacement"), f.plan("replacement")])).toEqual([
        { mode: "answer" },
        { mode: "answer" },
      ]);
      expect(await first).toBeInstanceOf(Error);
      expect(f.traces).toHaveLength(2);
      expect(await getTaskClassification(f.db, "first")).toBeNull();
      expect(await f.plan("replacement")).toEqual({ mode: "answer" });
      expect(f.traces).toHaveLength(2);
    } finally {
      await f.planner.stop();
      await f.close();
    }
  },
  15000,
);

test.each([false, true])(
  "Stop joins classification and rejects waiting replacement with remote=%s",
  async (remote) => {
    const f = await fixture(remote);
    try {
      const first = f.plan("first").catch((error: unknown) => error);
      await f.waitForFirst();
      await advanceLinearSessionGeneration(f.db, "session");
      const next = f.plan("replacement").catch((error: unknown) => error);
      await f.planner.stop("session");
      expect(await first).toBeInstanceOf(Error);
      expect(await next).toBeInstanceOf(Error);
      expect(f.traces).toHaveLength(1);
      expect(await getTaskClassification(f.db, "first")).toBeNull();
      expect(await getTaskClassification(f.db, "replacement")).toBeNull();
    } finally {
      await f.planner.stop();
      await f.close();
    }
  },
  15000,
);

test("a clarification resolution preserves its child-task redirect and guidance across restart", async () => {
  const home = tempHome();
  await withHomeStore(home, async (db) => {
    await saveTaskClassification(db, "request", { mode: "clarify", question: "Which outcome?" });
    await saveTaskClassification(db, "request", { mode: "artifact" });
    expect((await getTaskClassification(db, "request"))?.mode).toBe("clarify");
    await db.transaction((q) =>
      resolveTaskClassificationSteps(q, {
        taskKey: "request",
        itemId: "placeholder",
        context: "Change both children.",
      }),
    );
  });
  await withHomeStore(home, async (reopened) => {
    expect(await getTaskClassification(reopened, "request")).toEqual({
      mode: "code",
      redirect: { taskKey: "resolved:request", itemId: "placeholder" },
    });
    expect(await getTaskClassification(reopened, "resolved:request")).toEqual({
      mode: "code",
      context: "Change both children.",
      sourceItemId: "placeholder",
    });
  });
});

test("unavailable selected helper fails before local launch or classification persistence", async () => {
  const { db, close } = await tempStore();
  const home = tempHome();
  await ensureLinearSession(db, { sessionId: "session" });
  let localLaunches = 0;
  const planner = createTaskPlanner({
    store: db,
    pawsRoot: home,
    home,
    profile: () => ({ agent: "codex", model: null }),
    launch() {
      localLaunches++;
      throw new Error("Local launch is forbidden");
    },
    agentForSession() {
      return async () => {
        throw new Error("Remote helper transport is unavailable");
      };
    },
  });
  try {
    await expect(
      planner.plan({
        sessionId: "session",
        taskKey: "remote-unavailable",
        request: async () => "Explain this project",
      }),
    ).rejects.toThrow("Remote helper transport is unavailable");
    expect(localLaunches).toBe(0);
    expect(await getTaskClassification(db, "remote-unavailable")).toBeNull();
  } finally {
    await planner.stop();
    await close();
  }
});
