import { createHash } from "node:crypto";
import type { RunAgentOptions, RunAgentResult } from "../acp";
import type { StageTool, ToolRequest, ToolResult } from "../plugins";
import {
  MINIMUM_RUNNER_VERSION,
  runnerReleaseAtLeast,
  RUNNER_TOOL_LIMITS,
  type RunnerVersion,
} from "../runner-protocol";

/* Invariant: A version must be published with the isolated stage-tool protocol and
 * runner sandbox before this is set. Merely merging the code is not enough. */
const STAGE_TOOL_RUNNER_RELEASE: RunnerVersion | null = null;

export function stageToolCommandsEnabled(
  required: RunnerVersion | null = STAGE_TOOL_RUNNER_RELEASE,
  minimum: RunnerVersion = MINIMUM_RUNNER_VERSION,
) {
  return required !== null && runnerReleaseAtLeast(minimum.join("."), required);
}

export function stageToolCommand(
  tool: StageTool,
  request: ToolRequest,
): NonNullable<RunAgentOptions["checksCommand"]> {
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

export async function stageToolResult(name: string, result: RunAgentResult): Promise<ToolResult> {
  const failure = result.errorMessage ?? "";
  if (result.timedOut || /ran longer than/i.test(failure))
    throw new StageToolBlocked("The isolated check tool timed out.");
  if (/checksum/i.test(failure))
    throw new StageToolBlocked("The check tool checksum did not match.");
  if (/downloading|download|public internet/i.test(failure))
    throw new StageToolBlocked("The runner could not download a trusted check tool.");
  if (/larger than|wrote more|output limit/i.test(failure))
    throw new StageToolBlocked("The check tool exceeded its size limit.");
  if (/configuration not allowed/i.test(failure))
    throw new StageToolBlocked("The checkout contains an unsupported scanner configuration.");
  if (/complete candidate history/i.test(failure))
    throw new StageToolBlocked(
      "The trusted Git relay could not supply the required candidate history.",
    );
  if (/approved HTTPS destination/i.test(failure))
    throw new StageToolBlocked("The approved HTTPS destination could not be reached.");
  if (/declared safe JSON rows/i.test(failure))
    throw new StageToolBlocked("The check tool output did not match its safe report format.");
  if (/dedicated issue VM/i.test(failure))
    throw new StageToolBlocked("The check requires a dedicated issue VM.");
  if (/isolated environment/i.test(failure))
    throw new StageToolBlocked("The runner does not support the required check sandbox.");
  const report = result.toolReport;
  const output = result.checkToolOutput;
  if (
    result.stopReason !== "end_turn" ||
    !result.agentExited ||
    result.cancelled ||
    result.timedOut ||
    result.authRequired ||
    result.errorMessage ||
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
