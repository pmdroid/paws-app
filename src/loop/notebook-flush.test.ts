import { expect, test } from "bun:test";
import type { RunAgentOptions, RunAgentResult } from "../acp";
import {
  notebookChangesSteps,
  putNotebookMarksSteps,
  recordNotebookUseSteps,
  saveConversationSteps,
  type Db,
} from "../db";
import { tempStore } from "../../test/pglite";
import { withoutForeignKeys } from "../../test/pglite-fixtures";
import { editNotebook, readNotebook } from "../notebook";
import type { HostTools } from "./host-tools";
import {
  boundedNotebookTools,
  flushNotebook,
  NOTEBOOK_FLUSH_LIMITS,
  type NotebookFlushInput,
} from "./notebook-flush";

const scope = { workspaceId: "ws", kind: "repository", id: "acme/widgets" } as const;
const ended: RunAgentResult = {
  role: "reviewer",
  stopReason: "end_turn",
  timedOut: false,
  cancelled: false,
  authRequired: false,
  agentExited: true,
};
const untilAborted = (options: RunAgentOptions) =>
  new Promise<RunAgentResult>((resolve) => {
    const stop = () => resolve({ ...ended, stopReason: "cancelled", cancelled: true });
    if (options.signal!.aborted) stop();
    options.signal!.addEventListener("abort", stop, { once: true });
  });

function fakeTools() {
  const calls: Record<string, unknown>[] = [];
  const definition = (name: string) => ({ name, description: name, inputSchema: {} });
  const tools: HostTools = {
    definitions: [definition("notebook"), definition("add_label")],
    async call(_name, args) {
      calls.push(args);
      return { text: "ok" };
    },
  };
  return { tools, calls };
}

async function withFlush(
  body: (setup: {
    db: Db;
    lines: string[];
    flush(
      run: NotebookFlushInput["run"],
      more?: Partial<NotebookFlushInput>,
    ): ReturnType<typeof flushNotebook>;
  }) => Promise<void>,
) {
  const { db, close } = await tempStore();
  try {
    await withoutForeignKeys(db);
    const lines: string[] = [];
    await body({
      db,
      lines,
      flush: (run, more) =>
        flushNotebook({
          store: db,
          item: { id: "item", key: "ENG-1", title: "Export rows" },
          runId: "run-1",
          since: 100,
          tools: fakeTools().tools,
          turn: () => ({ worktreePath: "/work", pawsRoot: "/paws" }),
          run,
          journal: (line) => lines.push(line),
          ...more,
        }),
    });
  } finally {
    await close();
  }
}

test("the turn after work is read-only, has only the notebook tool and names the unmarked entries", () =>
  withFlush(async ({ db, lines, flush }) => {
    const history = JSON.stringify([{ kind: "response", body: "The export needs WAL." }]);
    await db.run(function* (q) {
      yield* saveConversationSteps(q, "item", history, null);
      const use = { itemId: "item", kind: "brief", chars: 10, now: 120 } as const;
      yield* recordNotebookUseSteps(q, scope, { ...use, entryIds: ["seen", "judged"] });
      yield* putNotebookMarksSteps(q, scope, [
        { entryId: "judged", itemId: "item", verdict: "useful", note: null, at: 50 },
      ]);
    });
    const turns: RunAgentOptions[] = [];
    expect(
      await flush(async (options) => {
        turns.push(options);
        return ended;
      }),
    ).toBe("done");
    const [turn] = turns;
    expect(turn).toMatchObject({
      role: "reviewer",
      readOnly: true,
      checkpoint: false,
      timeoutMs: NOTEBOOK_FLUSH_LIMITS.turnMs,
    });
    expect(turn!.hostTools!.definitions.map(({ name }) => name)).toEqual(["notebook"]);
    expect(turn!.prompt).toContain("this issue has not marked: seen.");
    expect(turn!.prompt).toContain("The export needs WAL.");
    expect(lines).toEqual(["notebook flush item=item run=run-1 outcome=done"]);
  }));

test("a run that already changed or marked a notebook gets no extra turn", () =>
  withFlush(async ({ db, flush }) => {
    const never = async (): Promise<RunAgentResult> => {
      throw new Error("The turn must not start");
    };
    await editNotebook(db, scope, [{ action: "add", content: "By another issue" }], {
      ...{ itemId: "other", actorId: "ann", now: 150 },
    });
    await editNotebook(db, scope, [{ action: "add", content: "Before this run" }], {
      ...{ itemId: "item", actorId: "ann", now: 90 },
    });
    expect(await flush(async () => ended)).toBe("done");
    const mark = { entryId: "e", itemId: "item", verdict: "wrong", note: null } as const;
    await db.run((q) => putNotebookMarksSteps(q, scope, [{ ...mark, at: 140 }]));
    expect(await flush(never)).toBe("used");
    await db.run((q) => putNotebookMarksSteps(q, scope, [{ ...mark, at: 60 }]));
    expect(await flush(async () => ended)).toBe("done");
    await editNotebook(db, scope, [{ action: "add", content: "During this run" }], {
      ...{ itemId: "item", actorId: "ann", now: 160 },
    });
    expect(await flush(never)).toBe("used");
    expect((await readNotebook(db, scope)).entries).toHaveLength(3);
    expect(await db.run((q) => notebookChangesSteps(q, scope, { limit: 10 }))).toHaveLength(3);
  }));

test("a turn that fails, refuses, runs too long or gets too large is journaled and never throws", () =>
  withFlush(async ({ lines, flush }) => {
    const thrown = async (): Promise<RunAgentResult> => {
      throw new Error("The runner is gone");
    };
    expect(await flush(thrown)).toBe("failed");
    expect(lines.join("\n")).toContain("The runner is gone");
    expect(await flush(async () => ({ ...ended, stopReason: "refusal" }))).toBe("failed");
    expect(await flush(async () => ({ ...ended, timedOut: true, stopReason: "timeout" }))).toBe(
      "timeout",
    );
    expect(await flush(untilAborted, { waitMs: 1 })).toBe("timeout");
    expect(
      await flush((options) => {
        void options.onEvent!({
          type: "session_update",
          sessionId: "s",
          update: {
            sessionUpdate: "usage_update",
            used: NOTEBOOK_FLUSH_LIMITS.contextTokens + 1,
            size: 200_000,
          },
        });
        return untilAborted(options);
      }),
    ).toBe("tokens");
    expect(
      await flush((options) => {
        const text = "x".repeat(NOTEBOOK_FLUSH_LIMITS.streamedChars / 2);
        for (let part = 0; part < 2; part++)
          void options.onEvent!({
            type: "session_update",
            sessionId: "s",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          });
        return untilAborted(options);
      }),
    ).toBe("tokens");
    expect(await flush(untilAborted, { signal: AbortSignal.abort() })).toBe("stopped");
    expect(lines.filter((line) => line.startsWith("notebook flush"))).toHaveLength(7);
  }));

test("the notebook tool of the turn is limited and stops with the turn", async () => {
  const { tools, calls } = fakeTools();
  const bounded = boundedNotebookTools(tools);
  const add = (content: string) => ({ action: "add", content });
  const call = (args: Record<string, unknown>) => bounded.tools.call("notebook", args);
  expect((await bounded.tools.call("add_label", {})).isError).toBe(true);
  expect((await call({ operations: [add("a"), add("b"), add("c")] })).isError).toBe(true);
  expect(await call({ operations: [add("a"), add("b")] })).toEqual({ text: "ok" });
  expect((await call({ operations: [add("c")] })).text).toContain("2 entries at most");
  expect(calls).toHaveLength(1);
  for (let used = 3; used < NOTEBOOK_FLUSH_LIMITS.toolCalls; used++)
    expect((await call({})).isError).toBeUndefined();
  expect((await call({})).isError).toBe(true);
  const late = boundedNotebookTools(tools);
  late.close();
  expect((await late.tools.call("notebook", {})).text).toBe("This turn has ended.");
});
