import { ArtifactRejectedError, type PublishArtifactHook } from "../acp";
import type { Db } from "../db";
import { addWorkItemFile, type WorkFileStorage } from "./store";

export const WORK_FILES_API_PATH = "/api/work/files";

/** The path a work item file downloads from. */
export function workFilePath(id: string): string {
  return `${WORK_FILES_API_PATH}/${encodeURIComponent(id)}`;
}

/**
 * Keeps what the agent publishes for work with no issue as an output file of the item, which the
 * work item page offers for download. Nothing goes to Linear.
 */
export function createWorkFileArtifactPublisher(options: {
  store: Db;
  storage: WorkFileStorage;
  itemId: string;
  /** Where the dashboard is served, for the link the agent is told. Null gives a path. */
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
      const path = workFilePath(result.file.id);
      return {
        url: options.origin ? new URL(path, options.origin).href : path,
        displayName: result.file.filename,
        note: "People can download it from the work item page in Paws.",
      };
    },
  };
}
