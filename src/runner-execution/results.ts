import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  type Stats,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { journalCaught } from "../journal";
import { ExecutionIdSchema } from "./jobs";
import {
  CLOSEOUT_LIVE_OUTPUT_MAX_BYTES,
  RUNNER_ARTIFACT_LIMITS,
  RunnerArtifactSchema,
} from "../runner-protocol";

export interface RunnerResults {
  root: string;
  runnerUid: number;
}

function privateFolder(info: Stats, options: RunnerResults): boolean {
  return info.isDirectory() && info.uid === options.runnerUid && (info.mode & 0o7777) === 0o700;
}

function openResultsRoot(options: RunnerResults): number {
  if (
    process.platform !== "linux" ||
    !isAbsolute(options.root) ||
    options.root.split("/").some((part) => part === "." || part === "..") ||
    !Number.isSafeInteger(options.runnerUid) ||
    options.runnerUid <= 0
  )
    throw new Error("Invalid runner results configuration");
  let fd = openSync("/", constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const part of options.root.split("/").filter(Boolean)) {
      const next = openSync(
        `/proc/self/fd/${fd}/${part}`,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      closeSync(fd);
      fd = next;
    }
    if (!privateFolder(fstatSync(fd), options)) throw new Error("Unsafe runner results root");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function checkResults(options: RunnerResults, directory: number): number {
  if (!privateFolder(fstatSync(directory), options)) {
    closeSync(directory);
    throw new Error("Unsafe runner results directory");
  }
  return directory;
}

function openResults(options: RunnerResults, executionId: string): number {
  ExecutionIdSchema.parse(executionId);
  const root = openResultsRoot(options);
  let directory: number;
  try {
    directory = openSync(
      `/proc/self/fd/${root}/${executionId}`,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
  } finally {
    closeSync(root);
  }
  return checkResults(options, directory);
}

export function createRunnerResultDirectory(options: RunnerResults, executionId: string): string {
  ExecutionIdSchema.parse(executionId);
  const root = openResultsRoot(options);
  let directory: number;
  try {
    const path = `/proc/self/fd/${root}/${executionId}`;
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      journalCaught(error, "results.createDirectory", null, "path may already exist");
    }
    directory = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } finally {
    closeSync(root);
  }
  try {
    fchmodSync(directory, 0o700);
  } catch (error) {
    closeSync(directory);
    throw error;
  }
  closeSync(checkResults(options, directory));
  return join(options.root, executionId);
}

export function readRunnerResultFile(
  options: RunnerResults,
  executionId: string,
  name:
    | "candidate.bundle"
    | "credentials.json"
    | "events.jsonl"
    | "closeout-output.json"
    | "result.json"
    | "phase.txt"
    | "agent-state.txt"
    | "runtimes.json"
    | "session.json"
    | `artifact-${string}.bytes`
    | `checkpoint-${string}.bundle`,
): Buffer {
  const limits = {
    "candidate.bundle": 536_870_912,
    "credentials.json": 2_097_152,
    "events.jsonl": 16_777_216,
    "closeout-output.json": 6 * CLOSEOUT_LIVE_OUTPUT_MAX_BYTES + 32_768,
    "result.json": 1_048_576,
    "phase.txt": 32,
    "agent-state.txt": 32,
    "runtimes.json": 65_536,
    "session.json": 65_536,
  };
  const limit = Object.hasOwn(limits, name)
    ? limits[name as keyof typeof limits]
    : name.startsWith("artifact-") &&
        name.endsWith(".bytes") &&
        RunnerArtifactSchema.shape.id.safeParse(name.slice(9, -6)).success
      ? RUNNER_ARTIFACT_LIMITS.video
      : /^checkpoint-[a-f0-9]{40}\.bundle$/.test(name)
        ? limits["candidate.bundle"]
        : null;
  if (limit === null) throw new Error("Invalid runner result filename");
  const directory = openResults(options, executionId);
  let fd: number | undefined;
  try {
    fd = openResultFile(options, directory, name, limit);
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const chunk = Buffer.alloc(Math.min(65_536, limit + 1 - total));
      let filled = 0;
      while (filled < chunk.length) {
        const count = readSync(fd, chunk, filled, chunk.length - filled, null);
        if (count === 0) {
          chunks.push(chunk.subarray(0, filled));
          return Buffer.concat(chunks, total);
        }
        filled += count;
        total += count;
        if (total > limit) throw new Error("Runner result exceeds size limit");
      }
      chunks.push(chunk);
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    closeSync(directory);
  }
}

export function readRunnerCredentials(options: RunnerResults, executionId: string): Buffer | null {
  try {
    return readRunnerResultFile(options, executionId, "credentials.json");
  } catch (error) {
    journalCaught(error, "results.readRunnerCredentials", null, "optional file may be absent");
    return null;
  }
}

function openResultFile(
  options: RunnerResults,
  directory: number,
  name: string,
  limit: number,
): number {
  const fd = openSync(
    `/proc/self/fd/${directory}/${name}`,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const info = fstatSync(fd);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== options.runnerUid ||
    (info.mode & 0o7777) !== 0o600 ||
    info.size > limit
  ) {
    closeSync(fd);
    throw new Error("Unsafe runner result file");
  }
  return fd;
}

export function readRunnerResultRange(
  options: RunnerResults,
  executionId: string,
  name: "session.ndjson.gz",
  offset: number,
  length: number,
  limit: number,
): Buffer {
  if (
    name !== "session.ndjson.gz" ||
    ![offset, length, limit].every(Number.isSafeInteger) ||
    offset < 0 ||
    length <= 0 ||
    offset > limit
  )
    throw new Error("Invalid runner result range");
  const directory = openResults(options, executionId);
  try {
    const fd = openResultFile(options, directory, name, limit);
    try {
      const bytes = Buffer.alloc(Math.min(length, limit - offset));
      let filled = 0;
      while (filled < bytes.length) {
        const count = readSync(fd, bytes, filled, bytes.length - filled, offset + filled);
        if (count === 0) break;
        filled += count;
      }
      return bytes.subarray(0, filled);
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(directory);
  }
}
