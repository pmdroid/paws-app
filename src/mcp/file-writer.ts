import { isTerminalWorkItemState, ulid, ULID_PATTERN } from "../core";
import { dashboardIssuePath } from "../dashboard-links";
import {
  auditWorkspaceAccessSteps,
  getWorkItemFileSteps,
  getWorkItemSteps,
  insertMcpFileWriteSteps,
  mcpFileWriteByKeySteps,
  mcpFileWriteSteps,
  resolveMcpFileWriteSteps,
  workspaceMemberSteps,
  workStartForItemSteps,
  followUpAccessibleSteps,
  type Db,
  type McpFileWriteRow,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import {
  addWorkItemFile,
  checkWorkFileInputs,
  removeWorkItemFile,
  WORK_FILE_CLOSED,
  WORK_FILE_OBSERVER,
  type WorkFileStorage,
} from "../work-files";
import type { RuntimeAuthorization } from "./access";
import {
  MCP_ATTACHMENT_LIMITS,
  type AddAttachmentResult,
  type DeleteAttachmentResult,
  type RuntimeReadScope,
} from "./contract";

export type FileWriteRefusal = { error: "not_found" | "refused" | "too_large"; message: string };

export interface AttachmentWriter {
  add(
    scope: RuntimeReadScope,
    input: { workId: string; name: string; contentBase64: string; idempotencyKey: string },
    origin: string | null,
  ): Promise<AddAttachmentResult | FileWriteRefusal>;
  remove(
    scope: RuntimeReadScope,
    input: { id: string; idempotencyKey: string },
  ): Promise<DeleteAttachmentResult | FileWriteRefusal>;
}

export const FILE_WORK_NOT_FOUND = "No work item with that id is visible to this connection.";
export const FILE_NOT_FOUND = "No file with that id was uploaded through this connection.";
export const FILE_TOO_LARGE =
  "A file sent through MCP is at most 1 MiB. Attach a larger file on the work item page in Paws.";
export const FILE_NOT_BASE64 =
  "Send the file as standard base64 with padding and no whitespace or other characters.";
const KEY_REUSED = "This idempotency key was used for another call.";
const REFUSED = "This request ended without a change in Paws.";

const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/;
const MAX_BASE64_CHARS = Math.ceil(MCP_ATTACHMENT_LIMITS.maxBytes / 3) * 4;

export function decodeCanonicalBase64(text: string): Uint8Array | FileWriteRefusal {
  if (text.length > MAX_BASE64_CHARS) return { error: "too_large", message: FILE_TOO_LARGE };
  if (text.length % 4 !== 0 || !BASE64.test(text))
    return { error: "refused", message: FILE_NOT_BASE64 };
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  if ((text.length / 4) * 3 - padding > MCP_ATTACHMENT_LIMITS.maxBytes)
    return { error: "too_large", message: FILE_TOO_LARGE };
  return new Uint8Array(Buffer.from(text, "base64"));
}

const refusal = (error: FileWriteRefusal["error"], message: string): FileWriteRefusal => ({
  error,
  message,
});

function storeRefusal(message: string, filename: string): FileWriteRefusal {
  const kept = "Paws can't keep ";
  if (message.startsWith(`${filename} `))
    return refusal("refused", `This file${message.slice(filename.length)}`);
  if (message.startsWith(`${kept}${filename}.`))
    return refusal("refused", `${kept}this file${message.slice(kept.length + filename.length)}`);
  return refusal("refused", message.split(filename).join("this file"));
}

type Reach =
  | { ok: true; item: WorkItemRecord; started: boolean; approval: boolean }
  | { ok: false; refusal: FileWriteRefusal };

function* reachSteps(q: Q, scope: RuntimeReadScope, idOrKey: string): Steps<Reach> {
  const hidden: Reach = { ok: false, refusal: refusal("not_found", FILE_WORK_NOT_FOUND) };
  const start = yield* workStartForItemSteps(q, scope.workspaceId, idOrKey);
  if (start === null || !(yield* followUpAccessibleSteps(q, start.itemId, scope))) return hidden;
  const item = yield* getWorkItemSteps(q, start.itemId);
  if (item === null) return hidden;
  const repository = start.repository?.toLowerCase() ?? null;
  if (repository !== null && !scope.repositories.includes(repository)) return hidden;
  const started = start.startedAt !== null;
  const owner = started
    ? start.startedBy === scope.userId
    : item.state === "proposed" && start.proposedBy === scope.userId;
  if (!owner) return hidden;
  const member = yield* workspaceMemberSteps(q, scope.workspaceId, scope.userId);
  if (member === null) return hidden;
  if (String(member.role) === "observer")
    return { ok: false, refusal: refusal("refused", WORK_FILE_OBSERVER) };
  if (isTerminalWorkItemState(item.state))
    return { ok: false, refusal: refusal("refused", WORK_FILE_CLOSED) };
  const preapproved = repository !== null && (scope.startRepositories ?? []).includes(repository);
  return { ok: true, item, started, approval: started && !preapproved };
}

const statusOf = (row: McpFileWriteRow, started: boolean) =>
  row.status === "requested" ? "requested" : started ? "queued" : "applied";

const urlOf = (item: WorkItemRecord, origin: string | null) =>
  origin === null ? null : `${origin.replace(/\/+$/, "")}${dashboardIssuePath(item.key)}`;

export function createLiveAttachmentWriter(options: {
  store: Db;
  storage: WorkFileStorage;
  now?: () => number;
}): AttachmentWriter {
  const { store, storage } = options;
  const now = options.now ?? Date.now;

  async function receipt(
    scope: RuntimeReadScope,
    key: string,
    action: "add" | "delete",
  ): Promise<
    | null
    | { row: McpFileWriteRow; refusal: FileWriteRefusal }
    | { row: McpFileWriteRow; item: WorkItemRecord | null }
  > {
    const row = await store.run((q) => mcpFileWriteByKeySteps(q, scope.grantId, key));
    if (row === null) return null;
    if (row.action !== action) return { row, refusal: refusal("refused", KEY_REUSED) };
    if (row.status === "refused") return { row, refusal: refusal("refused", REFUSED) };
    const item = await store.run((q) => getWorkItemSteps(q, row.itemId));
    return { row, item };
  }

  async function record(scope: RuntimeReadScope, row: McpFileWriteRow, subject: string) {
    try {
      await store.run((q) =>
        q.transaction(function* (tx) {
          yield* insertMcpFileWriteSteps(tx, row);
          yield* auditWorkspaceAccessSteps(tx, {
            workspaceId: scope.workspaceId,
            userId: scope.userId,
            action: `mcp.attachment.${row.action === "add" ? "added" : "deleted"}.${row.status}`,
            subject: `${scope.grantId}:${subject}`,
            now: row.createdAt,
          });
        }),
      );
      return row;
    } catch (error) {
      const stored = await store.run((q) =>
        mcpFileWriteByKeySteps(q, scope.grantId, row.idempotencyKey),
      );
      if (stored === null) throw error;
      return stored;
    }
  }

  function addResult(
    row: McpFileWriteRow,
    item: WorkItemRecord | null,
    origin: string | null,
  ): AddAttachmentResult {
    return {
      status: statusOf(row, item !== null && item.state !== "proposed"),
      id: row.status === "applied" ? row.fileId : null,
      request_id: row.id,
      untrusted_name: row.filename ?? "",
      media_type: row.mediaType ?? "",
      size_bytes: row.sizeBytes ?? 0,
      url: item === null ? null : urlOf(item, origin),
    };
  }

  return {
    async add(scope, input, origin) {
      const earlier = await receipt(scope, input.idempotencyKey, "add");
      if (earlier !== null)
        return "refusal" in earlier
          ? earlier.refusal
          : addResult(earlier.row, earlier.item, origin);
      const bytes = decodeCanonicalBase64(input.contentBase64);
      if (!(bytes instanceof Uint8Array)) return bytes;
      const reach = await store.run((q) => reachSteps(q, scope, input.workId));
      if (!reach.ok) return reach.refusal;
      const { item } = reach;
      const checked = await checkWorkFileInputs(store, item.id, [{ name: input.name, bytes }]);
      if (!checked.ok) return storeRefusal(checked.refusal.message, input.name);
      const file = checked.files[0]!;
      const at = now();
      const row: McpFileWriteRow = {
        id: ulid(at),
        workspaceId: scope.workspaceId,
        grantId: scope.grantId,
        userId: scope.userId,
        itemId: item.id,
        idempotencyKey: input.idempotencyKey,
        action: "add",
        status: "requested",
        fileId: null,
        filename: file.filename,
        mediaType: file.mediaType,
        sizeBytes: bytes.byteLength,
        contentBase64: input.contentBase64,
        createdAt: at,
        resolvedAt: null,
        resolvedBy: null,
      };
      if (reach.approval) return addResult(await record(scope, row, row.id), item, origin);
      const stored = await addWorkItemFile(store, storage, {
        itemId: item.id,
        direction: "input",
        source: "mcp",
        filename: file.filename,
        bytes,
        addedBy: scope.userId,
        grantId: scope.grantId,
        now: at,
      });
      if (!stored.ok) return storeRefusal(stored.refusal.message, input.name);
      const applied: McpFileWriteRow = {
        ...row,
        status: "applied",
        fileId: stored.file.id,
        contentBase64: null,
        resolvedAt: at,
      };
      return addResult(await record(scope, applied, stored.file.id), item, origin);
    },

    async remove(scope, input) {
      const earlier = await receipt(scope, input.idempotencyKey, "delete");
      if (earlier !== null) {
        if ("refusal" in earlier) return earlier.refusal;
        const started = earlier.item !== null && earlier.item.state !== "proposed";
        return {
          status: statusOf(earlier.row, started),
          id: earlier.row.fileId ?? "",
          request_id: earlier.row.id,
        };
      }
      const missing = refusal("not_found", FILE_NOT_FOUND);
      if (!ULID_PATTERN.test(input.id)) return missing;
      const file = await store.run((q) => getWorkItemFileSteps(q, input.id));
      if (file === null || file.source !== "mcp" || file.grantId !== scope.grantId) return missing;
      const reach = await store.run((q) => reachSteps(q, scope, file.itemId));
      if (!reach.ok) return reach.refusal.error === "not_found" ? missing : reach.refusal;
      const at = now();
      const row: McpFileWriteRow = {
        id: ulid(at),
        workspaceId: scope.workspaceId,
        grantId: scope.grantId,
        userId: scope.userId,
        itemId: file.itemId,
        idempotencyKey: input.idempotencyKey,
        action: "delete",
        status: reach.approval ? "requested" : "applied",
        fileId: file.id,
        filename: null,
        mediaType: null,
        sizeBytes: null,
        contentBase64: null,
        createdAt: at,
        resolvedAt: reach.approval ? null : at,
        resolvedBy: null,
      };
      if (!reach.approval) await removeWorkItemFile(store, storage, file);
      const saved = await record(scope, row, file.id);
      return { status: statusOf(saved, reach.started), id: file.id, request_id: saved.id };
    },
  };
}

export type FileWriteDecision =
  | { ok: true; request: McpFileWriteRow }
  | { ok: false; status: 403 | 404 | 409; message: string };

export async function decideMcpFileWrite(
  store: Db,
  storage: WorkFileStorage,
  input: {
    workspaceId: string;
    deciderId: string;
    requestId: string;
    decision: "approve" | "refuse";
    authorize: (grantId: string) => Promise<RuntimeAuthorization>;
    now?: number;
  },
): Promise<FileWriteDecision> {
  const at = input.now ?? Date.now();
  const row = await store.run((q) => mcpFileWriteSteps(q, input.requestId));
  if (row === null || row.workspaceId !== input.workspaceId)
    return { ok: false, status: 404, message: "Paws has no such file request." };
  if (row.status !== "requested")
    return { ok: false, status: 409, message: "This file request already ended." };
  const decider = await store.run((q) =>
    workspaceMemberSteps(q, input.workspaceId, input.deciderId),
  );
  if (decider === null || (decider.userId !== row.userId && decider.role !== "admin"))
    return {
      ok: false,
      status: 403,
      message: "Only the member who connected the app or an admin can decide this file request.",
    };
  const end = async (status: "applied" | "refused", fileId: string | null, message?: string) => {
    await store.run((q) =>
      q.transaction(function* (tx) {
        yield* resolveMcpFileWriteSteps(tx, {
          id: row.id,
          status,
          fileId,
          resolvedBy: input.deciderId,
          now: at,
        });
        yield* auditWorkspaceAccessSteps(tx, {
          workspaceId: row.workspaceId,
          userId: input.deciderId,
          action: `mcp.attachment.${row.action === "add" ? "added" : "deleted"}.${status}`,
          subject: `${row.grantId}:${fileId ?? row.id}`,
          now: at,
        });
      }),
    );
    const request = (await store.run((q) => mcpFileWriteSteps(q, row.id)))!;
    return message === undefined
      ? { ok: true as const, request }
      : { ok: false as const, status: 409 as const, message };
  };
  if (input.decision === "refuse") return end("refused", row.fileId);
  const authorized = await input.authorize(row.grantId);
  const reach = authorized.ok
    ? await store.run((q) => reachSteps(q, authorized.scope, row.itemId))
    : null;
  if (reach === null || !reach.ok)
    return end("refused", row.fileId, "The connection or the work is no longer in reach.");
  if (row.action === "delete") {
    const file = await store.run((q) => getWorkItemFileSteps(q, row.fileId ?? ""));
    if (file !== null) await removeWorkItemFile(store, storage, file);
    return end("applied", row.fileId);
  }
  const bytes = new Uint8Array(Buffer.from(row.contentBase64 ?? "", "base64"));
  const filename = row.filename ?? "";
  const checked = await checkWorkFileInputs(store, row.itemId, [{ name: filename, bytes }]);
  const stored = checked.ok
    ? await addWorkItemFile(store, storage, {
        itemId: row.itemId,
        direction: "input",
        source: "mcp",
        filename,
        bytes,
        addedBy: row.userId,
        grantId: row.grantId,
        now: at,
      })
    : checked;
  if (!stored.ok)
    return end("refused", null, storeRefusal(stored.refusal.message, filename).message);
  return end("applied", stored.file.id);
}
