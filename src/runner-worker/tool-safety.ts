import { gunzipSync } from "node:zlib";
import type { RunnerTool, RunnerToolFailure } from "../runner-protocol";

/* Why: It stays a plain error, so the message for people keeps its words. */
export const toolError = (kind: RunnerToolFailure, message: string) =>
  Object.assign(new Error(message), { toolFailure: kind });

export const toolFailureOf = (error: unknown): RunnerToolFailure | undefined =>
  (error as Partial<ReturnType<typeof toolError>> | null)?.toolFailure;

/* Security: We never extract paths onto the host. Read one regular member from a checked,
 * bounded gzip archive, rejecting ambiguities and extended headers rather than interpreting them. */
export function executableFromArchive(bytes: Buffer, member: string, maxBytes: number): Buffer {
  const failure = () =>
    new Error("The tool archive did not contain one bounded regular executable.");
  let archive: Buffer;
  try {
    archive = gunzipSync(bytes, { maxOutputLength: maxBytes + 2 * 1024 * 1024 });
  } catch {
    throw failure();
  }
  const string = (offset: number, length: number) =>
    archive
      .subarray(offset, offset + length)
      .toString("utf8")
      .split("\0", 1)[0] ?? "";
  let found: Buffer | undefined;
  let offset = 0;
  let entries = 0;
  let ended = false;
  while (offset + 512 <= archive.length) {
    if (archive.subarray(offset, offset + 512).every((byte) => byte === 0)) {
      ended = archive.subarray(offset).every((byte) => byte === 0);
      break;
    }
    if (++entries > 1024) throw failure();
    const checksum = string(offset + 148, 8).trim();
    const header = archive.subarray(offset, offset + 512);
    const sum = header.reduce(
      (total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte),
      0,
    );
    if (!/^[0-7]+$/.test(checksum) || Number.parseInt(checksum, 8) !== sum) throw failure();
    const sizeText = string(offset + 124, 12).trim();
    if (!/^[0-7]+$/.test(sizeText)) throw failure();
    const size = Number.parseInt(sizeText, 8);
    const end = offset + 512 + size;
    if (!Number.isSafeInteger(size) || size < 0 || end > archive.length) throw failure();
    const name = string(offset, 100);
    const prefix = string(offset + 345, 155);
    const type = archive[offset + 156];
    // Security: Only regular files and directories are supported; no PAX/GNU name changes or links.
    if (![0, 48, 53].includes(type ?? -1)) throw failure();
    if (!prefix && name === member) {
      if (found || (type !== 0 && type !== 48) || !size || size > maxBytes) throw failure();
      found = archive.subarray(offset + 512, end);
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!ended || !found) throw failure();
  return Buffer.from(found);
}

type Fields = NonNullable<NonNullable<RunnerTool["stage"]>["outputJsonFields"]>;
/* Security: A scanner that declares an exact row format never persists arbitrary stdout. */
export function validateToolOutput(bytes: Buffer, fields?: Fields): Buffer {
  if (!fields) return bytes;
  const fail = () =>
    toolError("output_format", "The check tool did not return its declared safe JSON rows.");
  let rows: unknown;
  try {
    rows = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw fail();
  }
  if (!Array.isArray(rows)) throw fail();
  const names = new Set(fields.map(({ name }) => name));
  if (!names.size || names.size !== fields.length) throw fail();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw fail();
    if (Object.keys(row).length !== names.size || Object.keys(row).some((name) => !names.has(name)))
      throw fail();
    for (const { name, type } of fields) {
      const value: unknown = row[name];
      if (type === "integer" ? !Number.isSafeInteger(value) : typeof value !== "string")
        throw fail();
    }
  }
  return Buffer.from(JSON.stringify(rows));
}
