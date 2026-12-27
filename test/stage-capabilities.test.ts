import { expect, test } from "bun:test";
import { installStage } from "../src/loop/stage-context";
import type { ObservationHandle, StageTool } from "../src/plugins";
import { attempt, stage, stageFixture } from "./stage-fixture";

const download = { url: "https://example.com/check", sha256: "a".repeat(64) };
const declaration: StageTool = {
  name: "check",
  version: "1.0.0",
  downloads: { x64: download, arm64: download },
};
const pass = { kind: "pass", evidence: [] } as const;

test("a stage can run only a tool it declared against base and head", async () => {
  const calls: string[] = [];
  const plugin = stage(["runTool"], async (_, context) => {
    for (const on of ["base", "head"] as const) {
      const result = await context.runTool({ tool: "check", on, args: ["--json"] });
      expect(result.stdout).toBe(on);
    }
    return pass;
  });
  const host = {
    ...stageFixture().host,
    tools: {
      async run(tool: StageTool, request: { on: string }) {
        expect(tool).toEqual(declaration);
        calls.push(request.on);
        return { exitCode: 0, stdout: request.on, stderr: "", files: [] };
      },
    },
  };
  const configured = { ...plugin, definition: { ...plugin.definition, tools: [declaration] } };
  expect(await installStage(configured)(attempt, host)).toEqual(pass);
  expect(calls).toEqual(["base", "head"]);
  await expect(installStage(plugin)(attempt, host)).rejects.toThrow("Undeclared stage tool");
});

test("page visits use only handles from this invocation and stay within bounds", async () => {
  const calls: string[] = [];
  const host = {
    ...stageFixture().host,
    pages: {
      async launch(on: string) {
        calls.push(on);
        return Object.freeze({}) as ObservationHandle;
      },
      async visit() {
        calls.push("visit");
        return [];
      },
      async close() {
        calls.push("close");
      },
    },
  };
  const plugin = stage(["launchTrustedCandidate", "visitPages"], async (_, context) => {
    const handle = await context.launchTrustedCandidate("base");
    const request = { handle, paths: ["/"], script: "1", viewport: { width: 1440, height: 900 } };
    await context.visitPages(request);
    await context.visitPages({ ...request, paths: ["//evil.example"] });
    return pass;
  });
  await expect(installStage(plugin)(attempt, host)).rejects.toThrow(
    "Page visit exceeds its limits",
  );
  expect(calls).toEqual(["base", "visit", "close"]);
  const foreign = stage(["visitPages"], async (_, context) => {
    await context.visitPages({
      handle: {} as ObservationHandle,
      paths: ["/"],
      script: "1",
      viewport: { width: 1440, height: 900 },
    });
    return pass;
  });
  await expect(installStage(foreign)(attempt, host)).rejects.toThrow("Invalid observation handle");
});
