import { expect, test } from "bun:test";
import { ensureLinearSession, getTaskClassificationSteps } from "../db";
import { tempStore } from "../../test/pglite";
import { classifyTask, classification } from "./task-classifier";
import { createTaskPlanner } from "./task-planner";

const estimate = { paths: ["src/loop/a.ts", "docs/*.md"], files: 2, lines: 40, confident: true };
const INSTRUCTION =
  "Name only repository-relative files the request itself names or clearly implies.";

test("a code answer with a valid estimate keeps it", () => {
  expect(classification({ mode: "code", estimate })).toEqual({
    mode: "code",
    estimate,
  });
});

test("an estimate on answer mode is dropped", () => {
  expect(classification({ mode: "answer", estimate })).toEqual({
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
  expect(classification({ mode: "code", repository: true, estimate: bad })).toEqual({
    mode: "code",
    repository: true,
  });
});

test("the prompt carries the estimate instruction", async () => {
  const prompts: string[] = [];
  const result = await classifyTask({
    request: "Fix src/loop/a.ts",
    signal: new AbortController().signal,
    helper: async ({ prompt }) => {
      prompts.push(prompt);
      return { mode: "code", estimate };
    },
  });
  expect(result).toEqual({ mode: "code", estimate });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(INSTRUCTION);
  expect(prompts[0]).toContain("Never read the repository.");
});

test("a planned classification stores the estimate", async () => {
  const { db, close } = await tempStore();
  try {
    await ensureLinearSession(db, { sessionId: "session" });
    const planner = createTaskPlanner({
      store: db,
      helper: async () => ({
        mode: "code",
        understood: "I understand this as a request to fix a.",
        estimate,
      }),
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
