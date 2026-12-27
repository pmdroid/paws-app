import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { RunAgentResult } from "../src/acp";
import {
  stageToolCommand,
  stageToolCommandsEnabled,
  stageToolResult,
} from "../src/loop/stage-tool";
import type { StageTool } from "../src/plugins";

const x64 = { url: "https://example.com/x64", sha256: "a".repeat(64) };
const arm64 = { url: "https://example.com/arm64", sha256: "b".repeat(64) };
const tool: StageTool = {
  name: "scanner",
  version: "1.0.0",
  downloads: { x64, arm64 },
  discardStderr: true,
};

test("unreleased isolated runner capability is gated independently of package install", () => {
  expect(stageToolCommandsEnabled()).toBe(false);
  expect(stageToolCommandsEnabled([0, 1, 150], [0, 1, 149])).toBe(false);
  expect(stageToolCommandsEnabled([0, 1, 150], [0, 1, 150])).toBe(true);
  const request = stageToolCommand(tool, { tool: tool.name, args: ["--json"], on: "base" });
  expect(request.tool?.stage).toEqual({
    downloads: { x64, arm64 },
    on: "base",
    discardStderr: true,
  });
});

test("private output is checked against the exact tool receipt before returning it", async () => {
  const blob = new Blob(["{}"]);
  const complete: RunAgentResult = {
    role: "implementer",
    agentExited: true,
    stopReason: "end_turn",
    cancelled: false,
    timedOut: false,
    authRequired: false,
    toolReport: {
      name: "scanner",
      exitCode: 1,
      durationMs: 10,
      output: {
        id: "receipt",
        path: "scanner.out",
        displayName: "scanner.out",
        mimeType: "application/octet-stream",
        sizeBytes: blob.size,
        sha256: createHash("sha256").update("{}").digest("hex"),
        attachToIssue: false,
      },
      stderrTail: "",
    },
    checkToolOutput: blob,
  };
  expect(await stageToolResult(tool.name, complete)).toEqual({
    exitCode: 1,
    stdout: "{}",
    stderr: "",
    files: [{ path: "scanner.out", source: blob }],
  });
  await expect(stageToolResult("other", complete)).rejects.toThrow("complete isolated");
  await expect(
    stageToolResult(tool.name, { ...complete, checkToolOutput: new Blob(["[]"]) }),
  ).rejects.toThrow("checksum");
  await expect(
    stageToolResult(tool.name, { ...complete, checkToolOutput: undefined }),
  ).rejects.toThrow("complete isolated");
  await expect(stageToolResult(tool.name, { ...complete, cancelled: true })).rejects.toThrow(
    "complete isolated",
  );
});
