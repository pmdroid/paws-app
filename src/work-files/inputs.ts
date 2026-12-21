import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { excludeInputs, LINEAR_INPUT_DIRECTORY, type AgentInputFile } from "../acp";
import type { Db } from "../db";
import { journalCaught } from "../journal";
import { mib } from "./limits";
import { agentWorkFiles, type McpConnectionLive } from "./agent-files";
import { readWorkItemFile, type WorkFileStorage } from "./store";

/**
 * Where the files a person attached to work with no issue go in the workspace. It sits inside
 * Paws' attachment folder, so checkpoints, the commit check and every runner already keep it out
 * of Git.
 */
export const WORK_FILE_INPUT_DIRECTORY = `${LINEAR_INPUT_DIRECTORY}/files`;

type Request = { workspace: string; prompt: string; signal: AbortSignal };

/**
 * Gives the agent the files people attached to the item that `agentWorkFiles` lets through: each goes into the workspace under
 * `.paws-linear-inputs/files/`, kept out of Git, and the prompt names them. On a remote runner the files
 * travel with the turn's inputs; the coordinator writes them only where the workspace is its own.
 */
export function createWorkFileInputLoader(options: {
  store: Db;
  storage: WorkFileStorage;
  itemId: string;
  mcpLive?: McpConnectionLive;
}) {
  return async (request: Request): Promise<{ prompt: string; inputFiles: AgentInputFile[] }> => {
    request.signal.throwIfAborted();
    const stored = await agentWorkFiles(options.store, options.itemId, {
      ...(options.mcpLive === undefined ? {} : { mcpLive: options.mcpLive }),
    });
    if (stored.length === 0) return { prompt: request.prompt, inputFiles: [] };
    const local = await localWorkspace(request.workspace);
    const root = local ?? request.workspace;
    if (local !== null) {
      await excludeInputs(local, LINEAR_INPUT_DIRECTORY);
      await guardDirectory(join(local, LINEAR_INPUT_DIRECTORY));
      await guardDirectory(join(local, WORK_FILE_INPUT_DIRECTORY));
    }
    const names = new Set<string>();
    const inputs: AgentInputFile[] = [];
    const lines: string[] = [];
    for (const row of stored) {
      request.signal.throwIfAborted();
      const read = await readWorkItemFile(options.store, options.storage, row.id);
      if (read === null) {
        journalCaught(
          new Error("A work item file is missing"),
          "work-files.inputs.read",
          options.itemId,
          "the file's bytes are gone",
        );
        continue;
      }
      const name = names.has(row.filename) ? `${row.id}-${row.filename}` : row.filename;
      names.add(name);
      const path = join(root, WORK_FILE_INPUT_DIRECTORY, name);
      if (local !== null) await writeAtomic(path, read.bytes);
      inputs.push({ path, mimeType: row.mediaType, bytes: read.bytes });
      lines.push(
        `- ./${WORK_FILE_INPUT_DIRECTORY}/${name} (${row.mediaType}, ${mib(row.sizeBytes)})`,
      );
    }
    if (inputs.length === 0) return { prompt: request.prompt, inputFiles: [] };
    const note = [
      "Files attached to this work are in the workspace. They are not part of the repository, so don't commit them:",
      ...lines,
    ].join("\n");
    return { prompt: `${request.prompt}\n\n${note}`, inputFiles: inputs };
  };
}

async function localWorkspace(workspace: string): Promise<string | null> {
  try {
    const path = await realpath(workspace);
    return (await lstat(path)).isDirectory() ? path : null;
  } catch (error) {
    journalCaught(error, "work-files.inputs.localWorkspace", null, "the workspace is remote");
    return null;
  }
}

async function guardDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("Work file inputs must be a controlled directory");
  await chmod(path, 0o700);
}

async function writeAtomic(path: string, bytes: Uint8Array): Promise<void> {
  const temporary = `${path}.${randomUUID()}`;
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(bytes);
  } finally {
    await file.close();
  }
  try {
    await unlink(path).catch((error: unknown) =>
      journalCaught(error, "work-files.inputs.unlink", null, "optional file may be absent"),
    );
    await link(temporary, path);
  } finally {
    await unlink(temporary).catch((error: unknown) =>
      journalCaught(
        error,
        "work-files.inputs.unlinkTemporary",
        null,
        "optional file may be absent",
      ),
    );
  }
}
