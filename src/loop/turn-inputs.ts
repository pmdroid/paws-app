import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { snapshotAgentInputs, type AgentInputFile, type RunAgentOptions } from "../acp";

/* Why: The files are made for a workspace, and the one of this turn is on its runner. */
export async function turnInputs(
  prepare: RunAgentOptions["prepareInputFiles"],
  prompt: string,
  signal: AbortSignal,
): Promise<{ prompt: string; files: AgentInputFile[] }> {
  if (!prepare) return { prompt, files: [] };
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "paws-turn-")));
  try {
    const prepared = await prepare({ workspace, prompt, signal });
    const files = snapshotAgentInputs(workspace, prepared.inputFiles).map((file) => ({
      ...file,
      path: relative(workspace, file.path).split(sep).join("/"),
    }));
    return { prompt: prepared.prompt, files };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
