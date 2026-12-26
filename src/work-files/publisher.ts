import { ArtifactRejectedError, type PublishArtifactHook } from "../acp";
import type { Db } from "../db";
import { mib, WORK_FILE_MAX_BYTES, WORK_FILE_TYPES_TEXT } from "./limits";
import { addWorkItemFile, listWorkItemFiles, type WorkFileStorage } from "./store";

export const WORK_FILES_API_PATH = "/api/work/files";

export function workFilePath(id: string): string {
  return `${WORK_FILES_API_PATH}/${encodeURIComponent(id)}`;
}

export const WORK_FILE_RULES = `Paws keeps files up to ${mib(WORK_FILE_MAX_BYTES)} each: ${WORK_FILE_TYPES_TEXT}. It keeps no ZIP and no Office files.`;

/* Why: One Markdown link per file the agent published for the item, for its finished message. A file published again under the same name is listed once, as its newest version. */
export async function workFileLinks(
  store: Db,
  itemId: string,
  origin: string | null,
): Promise<string[]> {
  const files = await listWorkItemFiles(store, itemId, "output");
  const newest = new Map(files.map((file) => [file.filename, file]));
  return [...newest.values()].map(
    (file) => `- [${file.filename.replace(/[\\[\]]/g, "\\$&")}](<${fileUrl(file.id, origin)}>)`,
  );
}

function fileUrl(id: string, origin: string | null): string {
  const path = workFilePath(id);
  return origin === null ? path : new URL(path, origin).href;
}

export function reportRefusedFiles(
  publisher: PublishArtifactHook,
  report: (message: string) => Promise<unknown>,
): PublishArtifactHook {
  return {
    ...publisher,
    async publish(artifact, context) {
      try {
        return await publisher.publish(artifact, context);
      } catch (error) {
        if (!context.signal.aborted)
          await report(
            error instanceof ArtifactRejectedError
              ? `${artifact.displayName} was not saved. ${error.message}`
              : `${artifact.displayName} was not saved, because the upload failed.`,
          );
        throw error;
      }
    },
  };
}

export function createWorkFileArtifactPublisher(options: {
  store: Db;
  storage: WorkFileStorage;
  itemId: string;
  origin: string | null;
  now?: () => number;
}): PublishArtifactHook {
  return {
    async begin(_request, context) {
      context.signal.throwIfAborted();
      return { async complete() {} };
    },
    async publish(artifact, context) {
      context.signal.throwIfAborted();
      if (context.evidence)
        throw new ArtifactRejectedError(
          "Paws keeps no Closeout evidence for this work yet. Describe the result in your response.",
        );
      const bytes = new Uint8Array(await artifact.bytes.arrayBuffer());
      const result = await addWorkItemFile(options.store, options.storage, {
        itemId: options.itemId,
        direction: "output",
        source: "agent",
        filename: artifact.displayName,
        bytes,
        runId: context.runId,
        ...(options.now ? { now: options.now() } : {}),
      });
      if (!result.ok) throw new ArtifactRejectedError(result.refusal.message);
      return {
        url: fileUrl(result.file.id, options.origin),
        displayName: result.file.filename,
        note: "People can download it from the work item page in Paws.",
      };
    },
  };
}
