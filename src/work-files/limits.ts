import { sniffMedia } from "../evidence";

/** The evidence sniffer reads this many bytes. */
const SNIFF_BYTES = 64;

/** One file, whether a person attached it or the work produced it. */
export const WORK_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** The files a person attaches to one work item, together. The agent's own input limit is 20 MiB. */
export const WORK_FILE_INPUT_LIMITS = { files: 10, bytes: 15 * 1024 * 1024 };
/** The files the work of one item may produce. */
export const WORK_FILE_OUTPUT_LIMIT = 50;

export type WorkFileRefusal = {
  reason:
    | "empty"
    | "name"
    | "size"
    | "type"
    | "count"
    | "unavailable"
    | "not_allowed"
    | "secret"
    | "secret_check";
  message: string;
};

const TEXT_TYPES: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
};

const TEXT_MEDIA_TYPES = new Set(["text/plain", ...Object.values(TEXT_TYPES)]);

export function isWorkFileText(mediaType: string): boolean {
  return TEXT_MEDIA_TYPES.has(mediaType);
}

/** The only types Paws stores a work item file as, each with the extension it downloads with. */
const STORED_TYPES: Record<string, { extension: string; matches: readonly string[] }> = {
  "text/plain": { extension: ".txt", matches: [".txt"] },
  "text/markdown": { extension: ".md", matches: [".md", ".markdown"] },
  "application/pdf": { extension: ".pdf", matches: [".pdf"] },
  "image/png": { extension: ".png", matches: [".png"] },
  "image/jpeg": { extension: ".jpg", matches: [".jpg", ".jpeg"] },
  "image/webp": { extension: ".webp", matches: [".webp"] },
  "image/gif": { extension: ".gif", matches: [".gif"] },
  "video/mp4": { extension: ".mp4", matches: [".mp4"] },
  "video/webm": { extension: ".webm", matches: [".webm"] },
  "application/json": { extension: ".json", matches: [".json"] },
  "text/csv": { extension: ".csv", matches: [".csv"] },
};

export const WORK_FILE_TYPES_TEXT =
  "Pictures (PNG, JPEG, GIF, WebP), MP4 and WebM videos, PDF, and UTF-8 text such as Markdown, CSV and JSON";

/**
 * Whether a character may be in a name: no path separators, no controls, which break a one-line
 * listing, and no line or direction marks, which can hide a name's real extension.
 */
function nameCharacter(character: string): boolean {
  const code = character.codePointAt(0)!;
  if (character === "/" || character === "\\" || code < 0x20) return false;
  if (code >= 0x7f && code <= 0x9f) return false;
  if (code === 0x2028 || code === 0x2029) return false;
  return !(code >= 0x202a && code <= 0x202e) && !(code >= 0x2066 && code <= 0x2069);
}

/** The name as given when Paws may store and offer a file under it, else null. Nothing is cleaned. */
export function workFileName(name: string): string | null {
  const characters = [...name];
  if (characters.length === 0 || characters.length > 255) return null;
  if (name === "." || name === "..") return null;
  return characters.every(nameCharacter) ? name : null;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
}

function starts(bytes: Uint8Array, magic: readonly number[]): boolean {
  return bytes.length >= magic.length && magic.every((byte, index) => bytes[index] === byte);
}

function ascii(bytes: Uint8Array, length: number): string {
  return String.fromCharCode(...bytes.subarray(0, length));
}

const ZIP_HEADERS = [
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
  [0x50, 0x4b, 0x07, 0x08],
] as const;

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
 * The type Paws stores a file as, read from its bytes and never from what the sender claimed.
 * Magic bytes win over the name; text must be UTF-8 with no NUL, and its name only says which kind
 * of text. Archives, and so Word and Excel files, are refused, as is anything else.
 */
export function workFileType(
  filename: string,
  bytes: Uint8Array,
): { ok: true; mediaType: string } | { ok: false; refusal: WorkFileRefusal } {
  const refused = {
    ok: false as const,
    refusal: {
      reason: "type" as const,
      message: `Paws can't keep ${filename}. It takes ${WORK_FILE_TYPES_TEXT}.`,
    },
  };
  if (ZIP_HEADERS.some((magic) => starts(bytes, magic))) return refused;
  const media = sniffMedia(bytes.subarray(0, SNIFF_BYTES));
  if (media !== null) return { ok: true, mediaType: media };
  const head = ascii(bytes, 6);
  if (head === "GIF87a" || head === "GIF89a") return { ok: true, mediaType: "image/gif" };
  if (head.startsWith("%PDF-")) return { ok: true, mediaType: "application/pdf" };
  if (!isText(bytes)) return refused;
  return { ok: true, mediaType: TEXT_TYPES[extensionOf(filename)] ?? "text/plain" };
}

/**
 * The name a file downloads under: its own when its extension matches its type, else with the
 * type's extension added, so a picture named `page.html` saves as `page.html.png`.
 */
export function workFileDownloadName(filename: string, mediaType: string): string {
  const type = STORED_TYPES[mediaType] ?? STORED_TYPES["text/plain"]!;
  return type.matches.includes(extensionOf(filename)) ? filename : `${filename}${type.extension}`;
}

/** The type a stored file is served as. Text of every kind is served as plain text. */
export function workFileServedType(mediaType: string): string {
  return mediaType.startsWith("text/") ||
    mediaType === "application/json" ||
    !STORED_TYPES[mediaType]
    ? "text/plain; charset=utf-8"
    : mediaType;
}

export function isWorkFileText(mediaType: string): boolean {
  return mediaType in STORED_TYPES && workFileServedType(mediaType) === "text/plain; charset=utf-8";
}

/** Whether one file may be stored, and under which name and type. */
export function checkWorkFile(
  name: string,
  bytes: Uint8Array,
): { ok: true; filename: string; mediaType: string } | { ok: false; refusal: WorkFileRefusal } {
  const filename = workFileName(name);
  if (filename === null)
    return {
      ok: false,
      refusal: {
        reason: "name",
        message:
          "Rename the file: a name has 1 to 255 characters and no slash, backslash, control or text direction characters.",
      },
    };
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
