/** One file, whether a person attached it or the work produced it. */
export const WORK_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** The files a person attaches to one work item, together. The agent's own input limit is 20 MiB. */
export const WORK_FILE_INPUT_LIMITS = { files: 10, bytes: 15 * 1024 * 1024 };
/** The files the work of one item may produce. */
export const WORK_FILE_OUTPUT_LIMIT = 50;

export type WorkFileRefusal = {
  reason: "empty" | "name" | "size" | "type" | "count" | "unavailable" | "not_allowed";
  message: string;
};

const TEXT_TYPES: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
};

const ARCHIVE_TYPES: Record<string, string> = {
  ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Names that promise a binary file: their bytes must be that file, not text. */
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".pdf",
  ...Object.keys(ARCHIVE_TYPES),
]);

/** Text that would run as a page or a picture with scripts when opened. Never stored. */
const REFUSED_TEXT = new Set([".html", ".htm", ".xhtml", ".svg", ".xml", ".js", ".mjs"]);

/** Types a browser may show inline: pictures. Everything else downloads. */
export const INLINE_WORK_FILE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export const WORK_FILE_TYPES_TEXT =
  "Pictures (PNG, JPEG, GIF, WebP), PDF, text files such as Markdown, CSV and JSON, and ZIP, Word, Excel and PowerPoint files";

/** The name the file is stored and offered under: no folders and no control characters. */
export function workFileName(name: string): string | null {
  const base = name.split(/[\\/]/).at(-1) ?? "";
  const cleaned = [...base]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("")
    .trim()
    .replace(/^\.+/, "");
  if (cleaned.length === 0 || cleaned.length > 200) return null;
  return cleaned;
}

function extensionOf(name: string): string {
  const match = /\.[a-z0-9]{1,10}$/i.exec(name);
  return match ? match[0].toLowerCase() : "";
}

function starts(bytes: Uint8Array, magic: readonly number[]): boolean {
  return bytes.length >= magic.length && magic.every((byte, index) => bytes[index] === byte);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (bytes.length < offset + length) return "";
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function binaryType(bytes: Uint8Array): string | null {
  if (starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a") return "image/gif";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  if (ascii(bytes, 0, 5) === "%PDF-") return "application/pdf";
  if (starts(bytes, [0x50, 0x4b, 0x03, 0x04]) || starts(bytes, [0x50, 0x4b, 0x05, 0x06]))
    return "application/zip";
  return null;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    decoder.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * The type Paws stores a file as, read from its bytes and not from what the sender claimed. Text
 * must be UTF-8; its name only says which kind of text. Anything else is refused.
 */
export function workFileType(
  filename: string,
  bytes: Uint8Array,
): { ok: true; mediaType: string } | { ok: false; refusal: WorkFileRefusal } {
  const extension = extensionOf(filename);
  const sniffed = binaryType(bytes);
  if (sniffed === "application/zip")
    return { ok: true, mediaType: ARCHIVE_TYPES[extension] ?? "application/zip" };
  if (sniffed !== null) return { ok: true, mediaType: sniffed };
  if (!REFUSED_TEXT.has(extension) && !BINARY_EXTENSIONS.has(extension) && isText(bytes))
    return { ok: true, mediaType: TEXT_TYPES[extension] ?? "text/plain" };
  return {
    ok: false,
    refusal: {
      reason: "type",
      message: `Paws can't keep ${filename}. It takes ${WORK_FILE_TYPES_TEXT}.`,
    },
  };
}

/** Whether one file may be stored, and under which name and type. */
export function checkWorkFile(
  name: string,
  bytes: Uint8Array,
): { ok: true; filename: string; mediaType: string } | { ok: false; refusal: WorkFileRefusal } {
  const filename = workFileName(name);
  if (filename === null)
    return { ok: false, refusal: { reason: "name", message: "Give the file a shorter name." } };
  if (bytes.byteLength === 0)
    return { ok: false, refusal: { reason: "empty", message: `${filename} is empty.` } };
  if (bytes.byteLength > WORK_FILE_MAX_BYTES)
    return {
      ok: false,
      refusal: {
        reason: "size",
        message: `${filename} is larger than ${mib(WORK_FILE_MAX_BYTES)}.`,
      },
    };
  const type = workFileType(filename, bytes);
  return type.ok ? { ok: true, filename, mediaType: type.mediaType } : type;
}

export function mib(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB`;
}
