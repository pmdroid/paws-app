import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { RunAgentResult } from "../src/acp";
import { EXECUTION_FAILURES } from "../src/db/schema-pg";
import { stageToolCommand, stageToolResult, toolFailure } from "../src/loop/stage-tool";
import type { StageTool } from "../src/plugins";

const x64 = { url: "https://example.com/x64", sha256: "a".repeat(64) };
const arm64 = { url: "https://example.com/arm64", sha256: "b".repeat(64) };
const tool: StageTool = {
  name: "scanner",
  version: "1.0.0",
  downloads: { x64, arm64 },
  discardStderr: true,
};

test("a program goes to the runner with both downloads and the side it reads", () => {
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
  const broken = {
    ...complete,
    errorMessage: "Run failed during checks: scanner could not start in its isolated environment.",
  };
  await expect(stageToolResult(tool.name, { ...broken, toolFailure: "sandbox" })).rejects.toThrow(
    "needs a newer runner",
  );
  await expect(stageToolResult(tool.name, broken)).rejects.toThrow("complete isolated");
  await expect(stageToolResult(tool.name, { ...complete, timedOut: true })).rejects.toThrow(
    "timed out",
  );
});

test("each kind of failure has its own sentence, and one without a kind the general one", () => {
  expect(
    Object.fromEntries(EXECUTION_FAILURES.map((kind) => [kind, toolFailure(kind).message])),
  ).toEqual({
    timed_out: "The isolated check tool timed out.",
    checksum: "The check tool checksum did not match.",
    download: "The runner could not download a trusted check tool.",
    size_limit: "The check tool exceeded its size limit.",
    configuration: "The checkout contains an unsupported scanner configuration.",
    history: "The trusted Git relay could not supply the required candidate history.",
    https_destination: "The approved HTTPS destination could not be reached.",
    output_format: "The check tool output did not match its safe report format.",
    shared_runner: "The check requires a dedicated issue VM.",
    sandbox:
      "The runner could not start the check's program in its sandbox. The check needs a newer runner.",
    no_issue_vm: "Check plugins require this work's awake VM.",
  });
  expect(toolFailure(null).message).toBe(
    "The runner did not return a complete isolated check tool result.",
  );
});
