import { createHash } from "node:crypto";
import type { RunAgentResult } from "../acp";
import { DEDICATED_CHECK_RUNNER_REQUIRED, type ExecutionFailure } from "../db";
import type { StageTool, ToolRequest, ToolResult } from "../plugins";
import { RUNNER_TOOL_LIMITS, type RunnerCommand } from "../runner-protocol";

export function stageToolCommand(
  tool: StageTool,
  request: ToolRequest,
): Pick<Extract<RunnerCommand, { type: "checks" }>, "rulecheckMode" | "tool"> {
  const { url, sha256 } = tool.downloads.x64;
  return {
    rulecheckMode: "shadow",
    tool: {
      name: tool.name,
      url,
      sha256,
      timeoutSeconds: RUNNER_TOOL_LIMITS.seconds,
      args: [...request.args],
      stage: {
        downloads: tool.downloads,
        on: request.on,
        ...(tool.trustedFiles ? { trustedFiles: [...tool.trustedFiles] } : {}),
        ...(tool.discardStderr !== undefined ? { discardStderr: tool.discardStderr } : {}),
        ...(tool.outputJsonFields ? { outputJsonFields: [...tool.outputJsonFields] } : {}),
        ...(tool.httpsHosts ? { httpsHosts: [...tool.httpsHosts] } : {}),
        ...(tool.requiresFullHistory ? { requiresFullHistory: true } : {}),
        ...(tool.refuseCandidateFiles
          ? { refuseCandidateFiles: [...tool.refuseCandidateFiles] }
          : {}),
      },
    },
  };
}

export class StageToolBlocked extends Error {}

const INCOMPLETE = "The runner did not return a complete isolated check tool result.";

const TOOL_FAILURES: Record<ExecutionFailure, string> = {
  timed_out: "The isolated check tool timed out.",
  checksum: "The check tool checksum did not match.",
  download: "The runner could not download a trusted check tool.",
  size_limit: "The check tool exceeded its size limit.",
  configuration: "The checkout contains an unsupported scanner configuration.",
  history: "The trusted Git relay could not supply the required candidate history.",
  https_destination: "The approved HTTPS destination could not be reached.",
  output_format: "The check tool output did not match its safe report format.",
  no_issue_vm: DEDICATED_CHECK_RUNNER_REQUIRED,
  shared_runner: "The check requires a dedicated issue VM.",
  sandbox:
    "The runner could not start the check's program in its sandbox. The check needs a newer runner.",
};

export type ToolRun = Pick<
  RunAgentResult,
  | "stopReason"
  | "agentExited"
  | "cancelled"
  | "timedOut"
  | "authRequired"
  | "errorMessage"
  | "toolFailure"
  | "toolReport"
  | "checkToolOutput"
>;

/* Security: Says why in Paws' own words, since a runner's message can hold what the tool printed. */
export function toolFailure(kind?: ExecutionFailure | null): StageToolBlocked {
  return new StageToolBlocked(kind ? TOOL_FAILURES[kind] : INCOMPLETE);
}

export async function stageToolResult(name: string, result: ToolRun): Promise<ToolResult> {
  if (result.timedOut) throw toolFailure("timed_out");
  if (result.errorMessage) throw toolFailure(result.toolFailure);
  const report = result.toolReport;
  const output = result.checkToolOutput;
  if (
    result.stopReason !== "end_turn" ||
    !result.agentExited ||
    result.cancelled ||
    result.timedOut ||
    result.authRequired ||
    !report ||
    report.name !== name ||
    !output ||
    output.size > RUNNER_TOOL_LIMITS.outputBytes ||
    report.output.sizeBytes !== output.size ||
    report.output.path !== name + ".out"
  )
    throw toolFailure();
  const bytes = await output.arrayBuffer();
  if (createHash("sha256").update(Buffer.from(bytes)).digest("hex") !== report.output.sha256)
    throw new StageToolBlocked("The check tool output checksum does not match its receipt.");
  return {
    exitCode: report.exitCode,
    stdout: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    stderr: report.stderrTail,
    files: [{ path: report.output.path, source: output }],
  };
}
