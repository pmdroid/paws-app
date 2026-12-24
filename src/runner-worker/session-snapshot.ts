import type { AgentSessionRef, AgentSessionSupport } from "../plugins";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  writeSync,
  type Stats,
} from "node:fs";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import { createGzip } from "node:zlib";

/** The bundle and its description in a run's output directory, for the runner runtime. */
export const SESSION_BUNDLE_FILE = "session.ndjson.gz";
export const SESSION_METADATA_FILE = "session.json";

/** A Grok session id is a UUIDv7 unless the client names one. */
const GROK_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** Grok gives a longer encoded cwd a slug and hash; that folder is not keyed by the path alone. */
const GROK_CWD_NAME_LIMIT = 255;
/** Grok's credential and settings files; never part of a bundle, at any depth. */
export const GROK_EXCLUDED_FILES: ReadonlySet<string> = new Set([
  "auth.json",
  "config.toml",
  "mcp_credentials.json",
  "managed_config.toml",
  "requirements.toml",
  "permission.toml",
]);
/** A file or folder name the restore accepts. */
const BUNDLE_NAME = /^[A-Za-z0-9._-]{1,255}$/;
/** A multiple of 3, so each piece but the last encodes to base64 without padding. */
const READ_BYTES = 196_608;

export class SessionTooLargeError extends Error {}

/**
 * The folder Grok groups a cwd's sessions under: the cwd URL-encoded with uppercase hex, so
 * `/var/lib/paws-agent/work/01J…` is `%2Fvar%2Flib%2Fpaws-agent%2Fwork%2F01J…`. Undefined when
 * the name passes 255 bytes and Grok would use a slug and hash instead.
 */
export function grokCwdFolder(cwd: string): string | undefined {
  let name = "";
  for (const byte of Buffer.from(cwd, "utf8"))
    name += /[A-Za-z0-9._~-]/.test(String.fromCharCode(byte))
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  return name.length <= GROK_CWD_NAME_LIMIT && name !== "." && name !== ".." ? name : undefined;
}

export type SessionBundle = {
  /** Relative to the agent home, as written in the bundle. */
  files: string[];
  /** Files next to the session that the allowlist refused. */
  refused: number;
  sizeBytes: number;
  sha256: string;
};

function child(directory: number, name: string, flags: number): number {
  return openSync(
    `/proc/self/fd/${directory}/${name}`,
    flags | constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** A regular file with one link, or null for anything the allowlist refuses. */
function regular(directory: number, name: string): { fd: number; info: Stats } | null {
  let fd: number;
  try {
    fd = child(directory, name, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return null;
    throw error;
  }
  const info = fstatSync(fd);
  if (info.isFile() && info.nlink === 1) return { fd, info };
  closeSync(fd);
  return null;
}

type SessionFile = { fd: number; info: Stats };

/**
 * A gzipped NDJSON bundle written to `output` as entries are added. Each line is
 * `{path, mode, data}` with `data` in base64; files are read in pieces, never whole.
 */
function bundleWriter(output: number, maxBytes: number, redact?: (text: string) => string) {
  const gzip = createGzip();
  const digest = createHash("sha256");
  let size = 0;
  let tooLarge = false;
  // Gzip emits data outside any await, so a write failure ends the stream with that error
  // and the next push, drain or finish rejects with it instead of escaping the worker.
  let failure: Error | undefined;
  gzip.on("error", (error: Error) => {
    failure ??= error;
  });
  gzip.on("data", (chunk: Buffer) => {
    if (tooLarge || failure) return;
    size += chunk.length;
    if (size > maxBytes) {
      tooLarge = true;
      return;
    }
    digest.update(chunk);
    try {
      for (let written = 0; written < chunk.length;) written += writeSync(output, chunk, written);
    } catch (error) {
      gzip.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
  const push = async (data: string | Buffer) => {
    if (failure) throw failure;
    if (tooLarge) throw new SessionTooLargeError();
    if (!gzip.write(data)) await once(gzip, "drain");
  };
  const files: string[] = [];
  const buffer = Buffer.alloc(READ_BYTES);
  return {
    files,
    async add(file: SessionFile, path: string) {
      files.push(path);
      await push(`{"path":${JSON.stringify(path)},"mode":${file.info.mode & 0o777},"data":"`);
      let pending = Buffer.alloc(0);
      let carry = "";
      const encode = async (bytes: Buffer, last: boolean) => {
        pending = Buffer.concat([pending, bytes]);
        const whole = last ? pending.length : pending.length - (pending.length % 3);
        if (whole) await push(pending.subarray(0, whole).toString("base64"));
        pending = pending.subarray(whole);
      };
      while (true) {
        let filled = 0;
        while (filled < buffer.length) {
          const count = readSync(file.fd, buffer, filled, buffer.length - filled, null);
          if (count === 0) break;
          filled += count;
        }
        const last = filled < buffer.length;
        if (!redact) await encode(buffer.subarray(0, filled), last);
        else {
          const text = carry + buffer.subarray(0, filled).toString("latin1");
          const word = last ? text.length : text.search(/[A-Za-z0-9_]{0,4096}$/);
          carry = text.slice(word);
          await encode(Buffer.from(redact(text.slice(0, word)), "latin1"), false);
          if (last) await encode(Buffer.from(redact(carry), "latin1"), true);
        }
        if (last) break;
      }
      await push('"}\n');
    },
    async finish(): Promise<{ sizeBytes: number; sha256: string }> {
      if (failure) throw failure;
      gzip.end();
      await finished(gzip);
      if (failure) throw failure;
      if (tooLarge) throw new SessionTooLargeError();
      return { sizeBytes: size, sha256: digest.digest("hex") };
    },
    destroy() {
      gzip.destroy();
    },
  };
}

const reserved = new Set([
  ".credentials.json",
  "auth.json",
  "config.toml",
  "mcp_credentials.json",
  ".ssh",
  ".paws",
  ".git",
  ".aws",
  ".env",
  ".config",
  ".local",
  ".paws-accounts",
]);
export function safeSessionPath(path: string) {
  return path
    .split("/")
    .every(
      (name) => BUNDLE_NAME.test(name) && name !== "." && name !== ".." && !reserved.has(name),
    );
}

export async function writeFileSessionBundle(
  support: AgentSessionSupport,
  options: AgentSessionRef & {
    home: string;
    output: number;
    maxBytes: number;
    redact?: (text: string) => string;
  },
): Promise<SessionBundle | null> {
  const ref = { sessionId: options.sessionId, cwd: options.cwd };
  if (!support.validId(ref.sessionId)) return null;
  const home = openSync(
    options.home,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  function directory<T>(parts: string[], read: (parent: number) => T) {
    let fd = home;
    try {
      for (const part of parts) {
        const next = child(fd, part, constants.O_DIRECTORY);
        if (fd !== home) closeSync(fd);
        fd = next;
      }
      return read(fd);
    } finally {
      if (fd !== home) closeSync(fd);
    }
  }
  const list = (path: string) => {
    if (!safeSessionPath(path)) throw new Error("Invalid session folder");
    try {
      return directory(path.split("/"), (fd) =>
        readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true })
          .filter((e) => e.isDirectory() || e.isFile())
          .map((e) => e.name + (e.isDirectory() ? "/" : ""))
          .sort(),
      );
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
  };
  const writer = bundleWriter(options.output, options.maxBytes, options.redact);
  try {
    const paths = support.find(list, ref);
    if (!paths?.length) return null;
    let refused = 0;
    for (const [index, path] of paths.entries()) {
      const parts = path.split("/");
      const name = parts.pop()!;
      const file =
        safeSessionPath(path) && support.accepts(path, ref)
          ? directory(parts, (fd) => regular(fd, name))
          : null;
      if (!file) {
        if (index === 0) return null;
        refused++;
        continue;
      }
      try {
        await writer.add(file, path);
      } finally {
        closeSync(file.fd);
      }
    }
    return { files: writer.files, refused, ...(await writer.finish()) };
  } finally {
    writer.destroy();
    closeSync(home);
  }
}

/**
 * Writes Grok's session folder for `sessionId` as a bundle to `output`: every file under
 * `.grok/sessions/<encoded cwd>/<sessionId>/`, subfolders included. Nothing else under `.grok`
 * is read: not `auth.json`, `config.toml`, `mcp_credentials.json`, the cwd folder's
 * `permission.toml`, the search index or other sessions. Links, files with more than one link,
 * other file types and credential names are refused. Returns null when the session has no
 * `updates.jsonl`, the log Grok's `session/load` reads.
 * Throws `SessionTooLargeError` once the gzipped bundle passes `maxBytes`.
 */
export async function writeGrokSessionBundle(options: {
  home: string;
  cwd: string;
  sessionId: string;
  output: number;
  maxBytes: number;
  redact?: (text: string) => string;
}): Promise<SessionBundle | null> {
  if (!GROK_SESSION_ID.test(options.sessionId)) throw new Error("Invalid Grok session id");
  const folder = grokCwdFolder(options.cwd);
  if (!folder) return null;
  const opened: number[] = [];
  const directory = (parent: number, name: string) => {
    const fd = child(parent, name, constants.O_DIRECTORY);
    opened.push(fd);
    return fd;
  };
  const writer = bundleWriter(options.output, options.maxBytes, options.redact);
  try {
    const home = openSync(options.home, constants.O_RDONLY | constants.O_DIRECTORY);
    opened.push(home);
    let session: number;
    try {
      session = directory(
        directory(directory(directory(home, ".grok"), "sessions"), folder),
        options.sessionId,
      );
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    let log: SessionFile | null;
    try {
      log = regular(session, "updates.jsonl");
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    if (!log) throw new Error("The Grok session log is not a regular file");
    closeSync(log.fd);

    let refused = 0;
    const walk = async (parent: number, path: string) => {
      const entries = readdirSync(`/proc/self/fd/${parent}`, { withFileTypes: true }).sort(
        (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      );
      for (const entry of entries) {
        // A name the restore would refuse is left out rather than spoiling the whole bundle.
        if (!BUNDLE_NAME.test(entry.name)) {
          refused++;
          continue;
        }
        if (entry.isDirectory()) {
          await walk(directory(parent, entry.name), `${path}/${entry.name}`);
          continue;
        }
        const file =
          entry.isFile() && !GROK_EXCLUDED_FILES.has(entry.name)
            ? regular(parent, entry.name)
            : null;
        if (!file) {
          refused++;
          continue;
        }
        try {
          await writer.add(file, `${path}/${entry.name}`);
        } finally {
          closeSync(file.fd);
        }
      }
    };
    await walk(session, `.grok/sessions/${folder}/${options.sessionId}`);
    return { files: writer.files, refused, ...(await writer.finish()) };
  } finally {
    writer.destroy();
    for (const fd of opened) closeSync(fd);
  }
}
