import { expect, test } from "bun:test";
import { useSettingsStore } from "../config";
import { createFakeGitReader } from "../closeout-spec";
import { readMirrorRepositoryConfig, parseRepositoryConfig } from "../repository-config";
import { stage } from "../../test/stage-fixture";
import { checkPipeline, resolvePipeline } from "./pipeline";

const home = "/fake/pipeline";
const plugin = stage([], async () => ({ kind: "pass", evidence: [] }));
const stages = [{ plugin }];
const trusted = (pipeline: string) =>
  readMirrorRepositoryConfig(
    "test",
    createFakeGitReader({
      ".agents/paws.yaml": "version: 1\npipeline: " + pipeline + "\n",
    }),
  );

test("only trusted main adds checks and versions stay pinned across resume", async () => {
  const active = await useSettingsStore(home, {
    async read() {
      return { experimental: { plugin_system: true } };
    },
    async update() {
      throw new Error("unexpected write");
    },
  });
  try {
    const yaml = "[{use: verify-widgets, with: {count: 2}}, {use: verify-widgets}]";
    const file = await trusted(yaml);
    expect(
      resolvePipeline(home, parseRepositoryConfig("version: 1\npipeline: " + yaml), stages),
    ).toBeUndefined();
    const frozen = resolvePipeline(home, file, stages);
    expect(frozen?.map((s) => s.config)).toEqual([{ count: 2 }, {}]);
    const saved = JSON.parse(JSON.stringify(frozen));
    await trusted("[{use: verify-widgets, with: {count: 9}}]");
    expect(checkPipeline(home, saved, stages)).toEqual(frozen);
    const changed = { ...plugin, definition: { ...plugin.definition, implementationVersion: "2" } };
    expect(() => checkPipeline(home, saved, [{ plugin: changed }])).toThrow("new attempt");
    expect(checkPipeline(home, saved, [])).toEqual(frozen);
    file.mainCommit = "bad";
    expect(() => resolvePipeline(home, file, stages)).toThrow("approved main");
  } finally {
    active.release();
  }
  expect(resolvePipeline(home, await trusted("[{use: unknown}]"), stages)).toBeUndefined();
});

test("pipeline additions reject unknown stages, settings, work stages and edits to existing checks", async () => {
  const active = await useSettingsStore(home, {
    async read() {
      return { experimental: { plugin_system: true } };
    },
    async update() {
      throw new Error("unexpected write");
    },
  });
  try {
    for (const yaml of [
      "null",
      "{}",
      "[{}]",
      "[{use: unknown}]",
      "[{use: verify-widgets, with: {count: abc}}]",
      "[{use: verify-widgets, with: {token: marker}}]",
      ...["remove", "replace", "order"].map((k) => "[{use: verify-widgets, " + k + ": lint}]"),
    ]) {
      const file = await trusted(yaml);
      expect(() => resolvePipeline(home, file, stages)).toThrow(/pipeline/i);
      expect(JSON.stringify(file)).not.toContain("marker");
    }
    const file = await trusted("[{use: verify-widgets}]");
    expect(() => resolvePipeline(home, file, [{ plugin: { ...plugin, phase: "work" } }])).toThrow(
      "pipeline[0] needs the verify-widgets plugin",
    );
    expect(resolvePipeline(home, await trusted("[]"), stages)).toBeUndefined();
    expect(resolvePipeline(home, parseRepositoryConfig("version: 1"), stages)).toBeUndefined();
  } finally {
    active.release();
  }
});
