import { expect, test } from "bun:test";
import type { TestSelect } from "../types";
import { bunTestAdapter } from "./runners";
import type { Snapshot } from "./types";

const FILES = {
  "src/a.ts": "export const a = 1;",
  "test/a.test.ts": 'import "../src/a";',
  "scripts/x.ts": "export const load = (name: string) => import(`./${name}.ts`);",
};

function plan(files: Record<string, string>, select: Partial<TestSelect> = {}) {
  const snapshot = (entries: Record<string, string>): Snapshot => {
    const sources = new Map(Object.entries(entries));
    return { paths: new Set(sources.keys()), read: (path) => sources.get(path) };
  };
  const base = snapshot(files);
  const head = snapshot({ ...files, "src/a.ts": "export const a = 2;" });
  return bunTestAdapter.plan({
    item: {
      id: "test",
      kind: "command",
      gate: "beforePR",
      exec: ["bun", "test"],
      timeoutSeconds: 60,
      select: { runner: "bun", ...select },
    },
    cwd: "/repo",
    dir: "/repo",
    base: "base",
    head: "head",
    reportDir: "/report",
    env: {},
    deadline: Date.now() + 60_000,
    changes: async () => [{ status: "M", path: "src/a.ts" }],
    readAtBase: async (path) => base.read(path),
    readAtHead: async (path) => head.read(path),
    snapshot: async (ref) => (ref === "base" ? base : head),
  });
}

test("an unreachable non-literal import does not affect selection", async () => {
  expect((await plan(FILES)).selection).toEqual({
    mode: "selected",
    exact: true,
    targets: ["test/a.test.ts"],
    reasons: ["test/a.test.ts reaches a changed path"],
  });
});

test("only tests that reach a non-literal import always run", async () => {
  const files = {
    ...FILES,
    "test/x.test.ts": 'import "../scripts/x";',
    "test/y.test.ts": 'import "./helper";',
    "test/helper.ts": 'import "../scripts/x";',
    "test/other.test.ts": "export {};",
  };
  const targets = ["test/a.test.ts", "test/x.test.ts", "test/y.test.ts"];
  const opaqueReasons = [
    "test/x.test.ts reaches scripts/x.ts, which has a non-literal dynamic import or require, so it always runs",
    "test/y.test.ts reaches scripts/x.ts, which has a non-literal dynamic import or require, so it always runs",
  ];
  expect((await plan(files, { over_max: "direct" })).selection).toEqual({
    mode: "selected",
    exact: true,
    targets,
    reasons: ["test/a.test.ts reaches a changed path", ...opaqueReasons],
  });
  expect((await plan(files, { max_selected: 1, over_max: "direct" })).selection).toEqual({
    mode: "selected",
    direct: true,
    affected: 3,
    targets,
    reasons: [
      "3 test files are selected, more than max_selected 1",
      "running the change's direct tests and leaving the rest to CI",
      "test/a.test.ts is a direct test of the change",
      ...opaqueReasons,
    ],
  });
});

test("an unparseable dependency still forces a fallback", async () => {
  const files = {
    ...FILES,
    "src/broken.ts": "export const broken = ;",
    "test/broken.test.ts": 'import "../src/broken";',
  };
  const { selection } = await plan(files);
  expect(selection.mode).toBe("full");
  expect(selection.reasons).toEqual([
    expect.stringContaining("at base: src/broken.ts could not be parsed:"),
    expect.stringContaining("at head: src/broken.ts could not be parsed:"),
  ]);
});
