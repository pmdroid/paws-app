import { redactCloseoutText } from "../../../runner-transcripts";
import { journalCaught } from "../journal";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import {
  listCloseoutProgressSteps,
  listWorkItemsSteps,
  type CloseoutProgressRecord,
  type CloseoutStepRecord,
  type Db,
  itemVisibleWith,
} from "../../../db";

export const ARTIFACT_API_PATH = "/api/closeout-artifact";

const CAP_BYTES = 256 * 1024;
export async function readCloseoutArtifact(input: {
  store: Db;
  sessionIds?: readonly string[];
  itemId: string;
  checkId: string;
  kind: string;
  head: string;
  policy: string;
  evidenceRoot: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ status: number; body: string }> {
  if (input.kind !== "log" && input.kind !== "evidence") return { status: 404, body: "Not found" };
  if (input.itemId.length === 0 || input.checkId.length === 0 || input.head.length === 0) {
    return { status: 404, body: "Not found" };
  }
  const item = (await input.store.run(listWorkItemsSteps)).find(
    (record) => publicId(record) === input.itemId || record.id === input.itemId,
  );
  if (item === undefined) return { status: 404, body: "Not found" };
  if (input.sessionIds !== undefined && !itemVisibleWith(item, input.sessionIds))
    return { status: 404, body: "Not found" };
  const rows = (await input.store.run(listCloseoutProgressSteps)).filter((row) => {
    if (row.itemId !== item.id) return false;
    if (row.head.toLowerCase() !== input.head.toLowerCase()) return false;
    if (row.policyDigest !== input.policy) return false;
    return row.steps.some((step) => step.id === input.checkId);
  });
  const row = rows.length === 1 ? rows[0] : undefined;
  if (row === undefined) return { status: 404, body: "Not found" };
  const step = row.steps.find((entry) => entry.id === input.checkId);
  if (step === undefined) return { status: 404, body: "Not found" };
  const portable = input.kind === "log" ? step.logPath : step.evidencePath;
  if (portable === null || !owns(row, step, input.kind, portable))
    return { status: 404, body: "Not found" };
  const file = resolveInside(input.evidenceRoot, row.taskId, portable);
  if (file === null) return { status: 404, body: "Not found" };
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (caughtError1) {
    journalCaught(
      caughtError1,
      "artifact.readCloseoutArtifact.readFileSync",
      input.itemId,
      "optional file may be absent",
    );
    return { status: 404, body: "Not found" };
  }
  const clipped = bytes.subarray(0, CAP_BYTES);
  const text = clipped.toString("utf8");
  const body = redactCloseoutText(text, input.env ?? process.env);
  return { status: 200, body };
}

function publicId(record: { id: string; key: string }): string {
  const trimmed = record.key.trim();
  return trimmed.length > 0 ? trimmed : record.id;
}

function owns(
  row: CloseoutProgressRecord,
  step: CloseoutStepRecord,
  kind: "log" | "evidence",
  portable: string,
): boolean {
  const parts = portable.split("/");
  if (parts.length < 5) return false;
  if (parts[0] !== (kind === "log" ? "logs" : "evidence")) return false;
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) return false;
  if (parts[1] !== row.policyDigest.replace(/^sha256:/, "")) return false;
  if (parts[2] !== row.head.toLowerCase()) return false;
  const leaf = parts[parts.length - 1] ?? "";
  const suffix = kind === "log" ? ".log" : ".json";
  if (!leaf.endsWith(suffix)) return false;
  const attempt = Number(leaf.slice(0, -suffix.length));
  if (!Number.isInteger(attempt) || attempt < 1 || (step.attempt > 0 && attempt !== step.attempt))
    return false;
  const idParts = step.id.split("/");
  if (idParts.some((part) => part.length === 0 || part === "." || part === "..")) return false;
  if (parts.length !== idParts.length + 4) return false;
  const middle = parts.slice(0, -1);
  for (let index = 0; index < idParts.length; index += 1) {
    if (middle[middle.length - idParts.length + index] !== idParts[index]) return false;
  }
  return true;
}

function resolveInside(evidenceRoot: string, taskId: string, portable: string): string | null {
  const task = taskId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);
  if (task.length === 0 || task === "." || task === "..") return null;
  const root = join(evidenceRoot, task);
  const absolute = join(root, ...portable.split("/"));
  try {
    if (!lstatSync(root).isDirectory()) return null;
    const evidenceReal = realpathSync(evidenceRoot);
    const rootReal = realpathSync(root);
    if (!rootReal.startsWith(evidenceReal.endsWith(sep) ? evidenceReal : evidenceReal + sep))
      return null;
    const fileReal = realpathSync(absolute);
    const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
    if (fileReal !== rootReal && !fileReal.startsWith(prefix)) return null;
    if (!lstatSync(absolute).isFile()) return null;
    return fileReal;
  } catch (caughtError2) {
    journalCaught(caughtError2, "artifact.resolveInside.isDirectory", taskId);
    return null;
  }
}
