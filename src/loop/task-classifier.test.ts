import { expect, test } from "bun:test";
import { join } from "node:path";
import type { RunAgentOptions, RunAgentResult } from "../acp";
import { ensureLinearSession, getTaskClassificationSteps } from "../db";
import { tempHome } from "../../test/helpers";
import { tempStore } from "../../test/pglite";
import { classifyTask, parseTaskClassification } from "./task-classifier";
import { createTaskPlanner } from "./task-planner";

const estimate = { paths: ["src/loop/a.ts", "docs/*.md"], files: 2, lines: 40, confident: true };
const INSTRUCTION =
  "Name only repository-relative files the request itself names or clearly implies.";

function replying(text: string, prompts: string[] = []) {
  return async (options: RunAgentOptions): Promise<RunAgentResult> => {
    prompts.push(options.prompt);
    void options.onEvent?.({
      type: "session_update",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    } as never);
    return {
      role: options.role,
      stopReason: "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
    };
  };
}

test("a code answer with a valid estimate keeps it", () => {
  expect(parseTaskClassification(JSON.stringify({ mode: "code", estimate }))).toEqual({
    mode: "code",
    estimate,
  });
});

test("an estimate on answer mode is dropped", () => {
  expect(parseTaskClassification(JSON.stringify({ mode: "answer", estimate }))).toEqual({
    mode: "answer",
  });
});

test.each([
  ["a non-integer lines", { ...estimate, lines: 12.5 }],
  ["a lone surrogate path", { ...estimate, paths: ["src/\ud800.ts"] }],
  ["51 paths", { ...estimate, paths: Array.from({ length: 51 }, (_, i) => `src/${i}.ts`) }],
  ["a ../x path", { ...estimate, paths: ["../x"] }],
  ["no paths", { ...estimate, paths: [] }],
  ["too many files", { ...estimate, files: 1001 }],
  ["a missing confident", { paths: estimate.paths, files: 2, lines: 40 }],
  ["a non-object", "small"],
])("%s drops the estimate and keeps the mode", (_, bad) => {
  expect(
    parseTaskClassification(JSON.stringify({ mode: "code", repository: true, estimate: bad })),
  ).toEqual({ mode: "code", repository: true });
});

test.each([false, true])(
  "the prompt carries the estimate instruction (planning %p)",
  async (planning) => {
    const prompts: string[] = [];
    const result = await classifyTask({
      itemId: "ENG-1",
      runId: "run-1",
      pawsRoot: tempHome(),
      request: "Fix src/loop/a.ts",
      profile: { agent: "claude", model: "opus" },
      signal: new AbortController().signal,
      launch: () => {
        throw new Error("The fake runner does not launch");
      },
      agentRunner: replying(JSON.stringify({ mode: "code", estimate }), prompts),
      planning,
    });
    expect(result).toEqual({ mode: "code", estimate });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(INSTRUCTION);
    expect(prompts[0]).toContain("Never read the repository.");
  },
);

test("a planned classification stores the estimate", async () => {
  const home = tempHome();
  const { db, close } = await tempStore();
  try {
    await ensureLinearSession(db, { sessionId: "session" });
    const planner = createTaskPlanner({
      store: db,
      home,
      pawsRoot: join(home, "paws"),
      launch: () => {
        throw new Error("The planner must use the session agent");
      },
      agentForSession: () =>
        replying(
          JSON.stringify({
            mode: "code",
            understood: "I understand this as a request to fix a.",
            estimate,
          }),
        ),
      profile: () => ({ agent: "codex", model: null }),
    });
    expect(
      await planner.plan({
        taskKey: "task",
        sessionId: "session",
        request: async () => "Fix src/loop/a.ts.",
      }),
    ).toEqual({ mode: "code", estimate });
    expect(await db.run((q) => getTaskClassificationSteps(q, "task"))).toEqual({
      mode: "code",
      estimate,
    });
  } finally {
    await close();
  }
});
