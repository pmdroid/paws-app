import { storedRow } from "./stored-row";
import { mcpFileWrite, type McpFileWriteStatus } from "./schema-pg";
import { and, asc, eq } from "drizzle-orm";
import type { Q, Steps } from "./db";

export { MCP_FILE_WRITE_STATUSES } from "./schema-pg";
export type { McpFileWriteStatus };

export type McpFileWriteRow = {
  id: string;
  workspaceId: string;
  grantId: string;
  userId: string;
  itemId: string;
  idempotencyKey: string;
  action: "add" | "delete";
  status: McpFileWriteStatus;
  fileId: string | null;
  filename: string | null;
  mediaType: string | null;
  sizeBytes: number | null;
  contentBase64: string | null;
  createdAt: number;
  resolvedAt: number | null;
  resolvedBy: string | null;
};

type Stored = Omit<McpFileWriteRow, "action"> & { action: string };

const rowOf = (row: Stored): McpFileWriteRow => ({
  ...storedRow(mcpFileWrite, row, row.id),
  action: row.action as McpFileWriteRow["action"],
});

export function* mcpFileWriteSteps(q: Q, id: string): Steps<McpFileWriteRow | null> {
  const w = q.t.mcpFileWrite;
  const row = yield* q.one(q.orm.select().from(w).where(eq(w.id, id)));
  return row === undefined ? null : rowOf(row);
}

export function* mcpFileWriteByKeySteps(
  q: Q,
  grantId: string,
  idempotencyKey: string,
): Steps<McpFileWriteRow | null> {
  const w = q.t.mcpFileWrite;
  const row = yield* q.one(
    q.orm
      .select()
      .from(w)
      .where(and(eq(w.grantId, grantId), eq(w.idempotencyKey, idempotencyKey))),
  );
  return row === undefined ? null : rowOf(row);
}

export function* insertMcpFileWriteSteps(q: Q, row: McpFileWriteRow): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.mcpFileWrite).values(row));
}

export function* resolveMcpFileWriteSteps(
  q: Q,
  input: {
    id: string;
    status: "applied" | "refused";
    fileId: string | null;
    resolvedBy: string | null;
    now: number;
  },
): Steps<boolean> {
  const w = q.t.mcpFileWrite;
  const done = yield* q.all(
    q.orm
      .update(w)
      .set({
        status: input.status,
        fileId: input.fileId,
        contentBase64: null,
        resolvedAt: input.now,
        resolvedBy: input.resolvedBy,
      })
      .where(and(eq(w.id, input.id), eq(w.status, "requested")))
      .returning({ id: w.id }),
  );
  return done.length === 1;
}

export function* pendingMcpFileWritesSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<McpFileWriteRow[]> {
  const w = q.t.mcpFileWrite;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(w)
      .where(and(eq(w.workspaceId, workspaceId), eq(w.userId, userId), eq(w.status, "requested")))
      .orderBy(asc(w.createdAt), asc(w.id)),
  );
  return rows.map(rowOf);
}
