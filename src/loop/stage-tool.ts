import { createHash } from "node:crypto";
import type { RunAgentResult } from "../acp";
import { DEDICATED_CHECK_RUNNER_REQUIRED } from "../db";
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

const TOOL_FAILURES: readonly (readonly [RegExp, string])[] = [
  [/ran longer than|took too long/i, "The isolated check tool timed out."],
  [/checksum/i, "The check tool checksum did not match."],
  [/downloading|download|public internet/i, "The runner could not download a trusted check tool."],
  [/larger than|wrote more|output limit/i, "The check tool exceeded its size limit."],
  [/configuration not allowed/i, "The checkout contains an unsupported scanner configuration."],
  [
    /complete candidate history/i,
    "The trusted Git relay could not supply the required candidate history.",
  ],
  [/approved HTTPS destination/i, "The approved HTTPS destination could not be reached."],
  [/declared safe JSON rows/i, "The check tool output did not match its safe report format."],
  [/awake VM/i, DEDICATED_CHECK_RUNNER_REQUIRED],
  [/dedicated issue VM/i, "The check requires a dedicated issue VM."],
  [
    /isolated environment/i,
    "The runner could not start the check's program in its sandbox. The check needs a newer runner.",
  ],
];

export type ToolRun = Pick<
  RunAgentResult,
  | "stopReason"
  | "agentExited"
  | "cancelled"
  | "timedOut"
  | "authRequired"
  | "errorMessage"
  | "toolReport"
  | "checkToolOutput"
>;

/* Security: Says why in Paws' own words, since a runner's message can hold what the tool printed. */
export function toolFailure(failure: string): StageToolBlocked {
  const known = TOOL_FAILURES.find(([pattern]) => pattern.test(failure));
  return new StageToolBlocked(
    known?.[1] ?? "The runner did not return a complete isolated check tool result.",
  );
}

export async function stageToolResult(name: string, result: ToolRun): Promise<ToolResult> {
  if (result.timedOut) throw toolFailure("ran longer than");
  if (result.errorMessage) throw toolFailure(result.errorMessage);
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
    throw new StageToolBlocked("The runner did not return a complete isolated check tool result.");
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
