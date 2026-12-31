import { ULID_PATTERN } from "../core";
import {
  auditWorkspaceAccessSteps,
  getWorkItemFileSteps,
  getWorkItemSteps,
  workStartSteps,
  type Db,
  type WorkItemFileRecord,
} from "../db";
import { redactAgentText } from "../runner-protocol";
import {
  isWorkFileText,
  listWorkItemFiles,
  readWorkItemFileStart,
  workFilePath,
  type WorkFileStorage,
} from "../work-files";
import type { MemberFile } from "../plugins";
import type { RuntimeReadScope } from "./contract";
import { createLiveAttachmentWriter, type AttachmentWriter } from "./file-writer";

export type AttachmentFile = WorkItemFileRecord;
export type AttachmentWork = { publicId: string; owner: string | null };

export interface AttachmentStore {
  files(itemId: string): Promise<AttachmentFile[]>;
  file(id: string): Promise<AttachmentFile | null>;
  work(itemId: string, workspaceId: string): Promise<AttachmentWork | null>;
  readStart(id: string, maxBytes: number): Promise<Uint8Array | null>;
  denied(scope: RuntimeReadScope, at: number): Promise<void>;
  writer?: AttachmentWriter;
}

export interface RuntimeAttachments {
  store: AttachmentStore;
  origin: () => string | null;
  secretsIn: (text: string) => readonly string[];
}

export const ATTACHMENT_DENIED_ACTION = "mcp.attachment.denied";

export function createLiveAttachmentStore(options: {
  store: Db;
  storage: WorkFileStorage;
}): AttachmentStore {
  const { store, storage } = options;
  return {
    writer: createLiveAttachmentWriter({ store, storage }),
    files: (itemId) => listWorkItemFiles(store, itemId),
    async file(id) {
      if (!ULID_PATTERN.test(id)) return null;
      return store.run((q) => getWorkItemFileSteps(q, id));
    },
    work(itemId, workspaceId) {
      return store.run(function* (q) {
        const item = yield* getWorkItemSteps(q, itemId);
        if (item === null) return null;
        const start = yield* workStartSteps(q, itemId);
        const owner =
          start === null || start.workspaceId !== workspaceId
            ? null
            : (start.startedBy ?? start.proposedBy);
        return { publicId: item.linearIdentifier?.trim() || item.id, owner };
      });
    },
    readStart: (id, maxBytes) => readWorkItemFileStart(store, storage, id, maxBytes),
    async denied(scope, at) {
      await store.run((q) =>
        auditWorkspaceAccessSteps(q, {
          workspaceId: scope.workspaceId,
          userId: scope.userId,
          action: ATTACHMENT_DENIED_ACTION,
          subject: scope.grantId,
          now: at,
        }),
      );
    },
  };
}

export function attachmentView(file: AttachmentFile, origin: string | null): MemberFile {
  const path = workFilePath(file.id);
  return {
    id: file.id,
    untrusted_name: file.filename,
    media_type: file.mediaType,
    size_bytes: file.sizeBytes,
    source: file.source,
    created_at: new Date(file.createdAt).toISOString(),
    url: origin === null ? path : new URL(path, origin).href,
  };
}

export const attachmentHasText = (file: AttachmentFile): boolean => isWorkFileText(file.mediaType);

const decoder = new TextDecoder("utf-8", { fatal: true });

export function textStart(bytes: Uint8Array, cut: boolean): string | null {
  let end = bytes.byteLength;
  if (cut) {
    let lead = end - 1;
    while (lead > end - 4 && lead > 0 && (bytes[lead]! & 0xc0) === 0x80) lead--;
    const first = bytes[lead];
    if (first !== undefined) {
      const length = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
      if (lead + length > end) end = lead;
    }
  }
  try {
    return decoder.decode(bytes.subarray(0, end));
  } catch {
    return null;
  }
}

export function redactAttachmentText(
  text: string,
  secretsIn: (text: string) => readonly string[],
): string {
  return redactAgentText(text, [...secretsIn(text)]).replace(
    /paws(?:at|rt)_[A-Za-z0-9_-]*$/,
    "[redacted]",
  );
}
