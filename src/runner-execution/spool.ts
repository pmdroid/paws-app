import { journalCaught } from "../journal";
import {
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { RunnerRepositoryNameSchema } from "../runner-protocol";
import { ExecutionIdSchema, RunnerJobSchema, type RunnerJob } from "./jobs";

export interface RunnerSpool {
  root: string;
  runnerUid: number;
  agentGid: number;
  /** The group whose write access a fresh snapshot source may carry. Defaults to the process's. */
  runnerGid?: number;
}

function openDirectory(path: string): number {
  return openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

function openAbsoluteDirectory(path: string): number {
  if (!isAbsolute(path) || path.split("/").some((part) => part === "." || part === ".."))
    throw new Error("Invalid runner directory path");
  let fd = openDirectory("/");
  try {
    for (const part of path.split("/").filter(Boolean)) {
      const next = openDirectory(`/proc/self/fd/${fd}/${part}`);
      closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function openRoot(spool: RunnerSpool): number {
  if (
    process.platform !== "linux" ||
    !isAbsolute(spool.root) ||
    spool.root.split("/").some((part) => part === "." || part === "..") ||
    !Number.isSafeInteger(spool.runnerUid) ||
    !Number.isSafeInteger(spool.agentGid) ||
    spool.runnerUid <= 0 ||
    spool.agentGid <= 0
  )
    throw new Error("Invalid runner spool configuration");
  const fd = openAbsoluteDirectory(spool.root);
  try {
    validateDirectory(fd, spool, true);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function validateDirectory(fd: number, spool: RunnerSpool, root = false): void {
  const stat = fstatSync(fd);
  if (
    !stat.isDirectory() ||
    stat.uid !== spool.runnerUid ||
    stat.gid !== spool.agentGid ||
    !((stat.mode & 0o7777) === 0o750 || (root && (stat.mode & 0o7777) === 0o2750))
  )
    throw new Error("Unsafe runner spool directory");
}

function readBounded(file: number, limit: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const chunk = Buffer.alloc(Math.min(65_536, limit - total + 1));
    let filled = 0;
    while (filled < chunk.length) {
      const count = readSync(file, chunk, filled, chunk.length - filled, total);
      if (count === 0) {
        chunks.push(chunk.subarray(0, filled));
        return Buffer.concat(chunks, total);
      }
      filled += count;
      total += count;
      if (total > limit) throw new Error("Runner input exceeds size limit");
    }
    chunks.push(chunk);
  }
}

function bundleHash(file: number): string {
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(65_536);
  let total = 0;
  while (true) {
    const count = readSync(file, chunk, 0, chunk.length, total);
    if (count === 0) return hash.digest("hex");
    total += count;
    if (total > 536_870_912) throw new Error("Runner bundle exceeds size limit");
    hash.update(chunk.subarray(0, count));
  }
}

/** The largest gzipped agent session bundle a job carries, as Paws caps a snapshot. */
const SESSION_BUNDLE_MAX_BYTES = 1_073_741_824;
const SESSION_BUNDLE_FILE = "session.ndjson.gz";
const REPOSITORY_BLOBS_FILE = "repository-blobs.pack";

function openBundleSource(path: string, spool: RunnerSpool, limit = 536_870_912): number {
  if (!isAbsolute(path) || path.endsWith("/")) throw new Error("Invalid repository bundle path");
  const directory = openAbsoluteDirectory(dirname(path));
  let source: number;
  try {
    source = openSync(
      `/proc/self/fd/${directory}/${basename(path)}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } finally {
    closeSync(directory);
  }
  const info = fstatSync(source);
  if (
    !info.isFile() ||
    info.uid !== spool.runnerUid ||
    info.nlink !== 1 ||
    (info.mode & 0o7027) !== 0 ||
    info.size === 0 ||
    info.size > limit
  ) {
    closeSync(source);
    throw new Error("Unsafe repository bundle source");
  }
  return source;
}

/**
 * Whether a fresh snapshot source's mode is safe to copy. The packaged runner runs with
 * `UMask=0007`, so what it extracts is group-writable; only its own group may hold that write.
 */
function freshSourceModeSafe(info: Stats, runnerGid: number): boolean {
  return (info.mode & 0o7002) === 0 && ((info.mode & 0o020) === 0 || info.gid === runnerGid);
}

function snapshotTree(
  directory: number,
  spool: RunnerSpool,
  stored: boolean,
  destination?: number,
): string {
  const hash = createHash("sha256");
  const repositoryRoot = realpathSync(`/proc/self/fd/${directory}`);
  const ancestors = new Set<string>();
  const runnerGid = spool.runnerGid ?? process.getgid?.() ?? -1;
  let total = 0;
  function openSource(fd: number, name: string): number {
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const path = `/proc/self/fd/${fd}/${name}`;
    try {
      return openSync(path, flags);
    } catch (error) {
      if (stored || (error as NodeJS.ErrnoException).code !== "ELOOP") throw error;

      const target = realpathSync(path);
      if (
        !target.startsWith(`${repositoryRoot}/`) ||
        target
          .slice(repositoryRoot.length + 1)
          .split("/")
          .some((part) => part.toLowerCase() === ".git")
      )
        throw new Error("Task repository link escapes its source snapshot", { cause: error });
      journalCaught(error, "spool.openSource.openSync", null);
      const parts = target.slice(repositoryRoot.length + 1).split("/");
      let parent = openDirectory(`/proc/self/fd/${directory}/.`);
      try {
        for (const part of parts.slice(0, -1)) {
          const next = openDirectory(`/proc/self/fd/${parent}/${part}`);
          closeSync(parent);
          parent = next;
        }
        return openSync(`/proc/self/fd/${parent}/${parts.at(-1)}`, flags);
      } finally {
        closeSync(parent);
      }
    }
  }
  function visit(fd: number, target: number | undefined, prefix: string) {
    const info = fstatSync(fd);
    if (
      !info.isDirectory() ||
      info.uid !== spool.runnerUid ||
      (stored
        ? info.gid !== spool.agentGid || (info.mode & 0o7777) !== 0o750
        : !freshSourceModeSafe(info, runnerGid))
    )
      throw new Error(
        `Unsafe task repository directory: ${prefix.slice(0, -1) || "."} (${info.uid}:${info.gid} ${(info.mode & 0o7777).toString(8)})`,
      );
    const identity = `${info.dev}:${info.ino}`;
    if (ancestors.has(identity)) throw new Error("Task repository contains a directory cycle");
    ancestors.add(identity);
    for (const name of readdirSync(`/proc/self/fd/${fd}`).sort()) {
      const relative = `${prefix}${name}`;
      total += 512 + Buffer.byteLength(name);
      if (name.toLowerCase() === ".git" || Buffer.byteLength(relative) > 4096)
        throw new Error("Unsafe task repository path");
      if (total > 536_870_912) throw new Error("Task repository exceeds size limit");
      const source = openSource(fd, name);
      let output: number | undefined;
      try {
        const stat = fstatSync(source);
        if (stat.isDirectory()) {
          hash.update(JSON.stringify([relative, "directory"]));
          if (target !== undefined) {
            const path = `/proc/self/fd/${target}/${name}`;
            mkdirSync(path, { mode: 0o750 });
            output = openDirectory(path);
            fchownSync(output, spool.runnerUid, spool.agentGid);
            fchmodSync(output, 0o750);
          }
          visit(source, output, `${relative}/`);
        } else {
          if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.uid !== spool.runnerUid ||
            (stored
              ? stat.gid !== spool.agentGid || (stat.mode & 0o7777) !== 0o640
              : !freshSourceModeSafe(stat, runnerGid))
          )
            throw new Error("Unsafe task repository file");
          total += stat.size;
          if (total > 536_870_912) throw new Error("Task repository exceeds size limit");
          hash.update(JSON.stringify([relative, "file", stat.size]));
          if (target !== undefined) {
            output = openSync(
              `/proc/self/fd/${target}/${name}`,
              constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
              0o600,
            );
            fchownSync(output, spool.runnerUid, spool.agentGid);
            fchmodSync(output, 0o640);
          }
          const chunk = Buffer.alloc(65_536);
          let offset = 0;
          while (offset < stat.size) {
            const count = readSync(
              source,
              chunk,
              0,
              Math.min(chunk.length, stat.size - offset),
              offset,
            );
            if (count === 0) throw new Error("Task repository file changed");
            hash.update(chunk.subarray(0, count));
            if (output !== undefined) {
              let written = 0;
              while (written < count) written += writeSync(output, chunk, written, count - written);
            }
            offset += count;
          }
          const after = fstatSync(source);
          if (
            after.size !== stat.size ||
            after.mtimeMs !== stat.mtimeMs ||
            after.ctimeMs !== stat.ctimeMs
          )
            throw new Error("Task repository file changed");
        }
        if (output !== undefined) fsyncSync(output);
      } finally {
        closeSync(source);
        if (output !== undefined) closeSync(output);
      }
    }
    ancestors.delete(identity);
  }
  visit(directory, destination, "");
  return hash.digest("hex");
}

function taskRepository(directory: number, spool: RunnerSpool): string {
  const fd = openDirectory(`/proc/self/fd/${directory}/repository`);
  try {
    return snapshotTree(fd, spool, true);
  } finally {
    closeSync(fd);
  }
}

export type RunnerJobInputs = {
  inputFiles: { path: string; mimeType: string; bytes: Uint8Array }[];
  prompt?: string;
  retro?: { digest: Uint8Array; prompt: Uint8Array };
};
const RETRO_BLOBS = { digest: "retro-digest.bytes", prompt: "retro-prompt.bytes" } as const;
function inputDescriptors(job: RunnerJob) {
  return job.command.type === "run" || job.command.type === "review" || job.command.type === "task"
    ? { files: job.command.inputFiles ?? [], context: job.command.promptContext }
    : { files: [], context: undefined };
}
function inputHash(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}
function readInputContents(directory: number, spool: RunnerSpool, job: RunnerJob): RunnerJobInputs {
  function read(name: string, descriptor: { sizeBytes: number; sha256: string }) {
    const fd = openSync(
      `/proc/self/fd/${directory}/${name}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = fstatSync(fd);
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.uid !== spool.runnerUid ||
        info.gid !== spool.agentGid ||
        (info.mode & 0o7777) !== 0o640 ||
        info.size !== descriptor.sizeBytes
      )
        throw new Error("Unsafe runner input contents");
      const bytes = readBounded(fd, descriptor.sizeBytes);
      if (bytes.length !== descriptor.sizeBytes || inputHash(bytes) !== descriptor.sha256)
        throw new Error("Runner input content integrity failed");
      return bytes;
    } finally {
      closeSync(fd);
    }
  }
  if (job.command.type === "retro")
    return {
      inputFiles: [],
      retro: {
        digest: read(RETRO_BLOBS.digest, job.command.digest),
        prompt: read(RETRO_BLOBS.prompt, job.command.prompt),
      },
    };
  const { files, context } = inputDescriptors(job);
  const inputFiles = files.map((file) => ({
    path: file.path,
    mimeType: file.mimeType,
    bytes: read(`input-${file.id}.bytes`, file),
  }));
  let prompt = "prompt" in job.command ? job.command.prompt : undefined;
  if (context) {
    const bytes = read("prompt.bytes", context);
    prompt = bytes.toString("utf8");
    if (!Buffer.from(prompt, "utf8").equals(bytes))
      throw new Error("Runner prompt context is not UTF-8");
  }
  return { inputFiles, ...(prompt === undefined ? {} : { prompt }) };
}
function readJob(fd: number, spool: RunnerSpool, executionId: string): RunnerJob {
  const file = openSync(
    `/proc/self/fd/${fd}/job.json`,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(file);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== spool.runnerUid ||
      stat.gid !== spool.agentGid ||
      (stat.mode & 0o7777) !== 0o640 ||
      stat.size > 524_288
    )
      throw new Error("Unsafe runner job file");
    const job = RunnerJobSchema.parse(JSON.parse(readBounded(file, 524_288).toString("utf8")));
    if (job.executionId !== executionId) throw new Error("Runner job identity mismatch");
    if (carriesBundle(job.command)) {
      const bundle = openSync(
        `/proc/self/fd/${fd}/repository.bundle`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        validateBundle(bundle, spool);
      } finally {
        closeSync(bundle);
      }
      const blobs = openOptional(`/proc/self/fd/${fd}/${REPOSITORY_BLOBS_FILE}`);
      if (blobs !== undefined)
        try {
          validateBundle(blobs, spool);
        } finally {
          closeSync(blobs);
        }
    }
    if (job.command.type === "task" && job.command.repository) taskRepository(fd, spool);
    readInputContents(fd, spool, job);
    return job;
  } finally {
    closeSync(file);
  }
}

export function readRunnerJob(spool: RunnerSpool, executionId: string): RunnerJob {
  ExecutionIdSchema.parse(executionId);
  const root = openRoot(spool);
  let directory: number | undefined;
  try {
    directory = openDirectory(`/proc/self/fd/${root}/${executionId}`);
    validateDirectory(directory, spool);
    return readJob(directory, spool, executionId);
  } finally {
    if (directory !== undefined) closeSync(directory);
    closeSync(root);
  }
}

export function readRunnerJobInputs(spool: RunnerSpool, executionId: string): RunnerJobInputs {
  ExecutionIdSchema.parse(executionId);
  const root = openRoot(spool);
  let directory: number | undefined;
  try {
    directory = openDirectory(`/proc/self/fd/${root}/${executionId}`);
    validateDirectory(directory, spool);
    const job = readJob(directory, spool, executionId);
    return readInputContents(directory, spool, job);
  } finally {
    if (directory !== undefined) closeSync(directory);
    closeSync(root);
  }
}
const carriesBundle = (command: RunnerJob["command"]) =>
  command.type === "run" ||
  command.type === "review" ||
  command.type === "checks" ||
  (command.type === "helper" && command.purpose === "probe_write");

function validateBundle(file: number, spool: RunnerSpool): void {
  const info = fstatSync(file);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== spool.runnerUid ||
    info.gid !== spool.agentGid ||
    (info.mode & 0o7777) !== 0o640 ||
    info.size === 0 ||
    info.size > 536_870_912
  )
    throw new Error("Unsafe runner repository bundle");
}

export function runnerRepositoryBundlePath(spool: RunnerSpool, executionId: string): string {
  const job = readRunnerJob(spool, executionId);
  if (!carriesBundle(job.command)) throw new Error("Job has no repository");
  return join(spool.root, executionId, "repository.bundle");
}

export function runnerRepositoryBlobsPath(
  spool: RunnerSpool,
  executionId: string,
): string | undefined {
  runnerRepositoryBundlePath(spool, executionId);
  const path = join(spool.root, executionId, REPOSITORY_BLOBS_FILE);
  const fd = openOptional(path);
  if (fd === undefined) return undefined;
  try {
    validateBundle(fd, spool);
  } finally {
    closeSync(fd);
  }
  return path;
}

function openOptional(path: string): number | undefined {
  try {
    return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function runnerTaskRepositoryPath(spool: RunnerSpool, executionId: string): string {
  const job = readRunnerJob(spool, executionId);
  if (job.command.type !== "task" || !job.command.repository)
    throw new Error("Job has no task repository");
  return join(spool.root, executionId, "repository");
}

function helperRepositoryJob(spool: RunnerSpool, executionId: string, repository?: string) {
  const job = readRunnerJob(spool, executionId);
  if (
    (job.command.type === "run"
      ? !job.command.addRepositories
      : job.command.type !== "helper" ||
        (job.command.purpose !== "slack_reply" && job.command.purpose !== "consult") ||
        !job.command.repositories) ||
    (repository !== undefined && !RunnerRepositoryNameSchema.safeParse(repository).success)
  )
    throw new Error("Job takes no helper repositories");
  return join(spool.root, executionId, "repositories");
}

export function runnerHelperRepositories(
  spool: RunnerSpool,
  executionId: string,
): { repository: string; commit: string; path: string }[] {
  const root = helperRepositoryJob(spool, executionId);
  const list = (path: string) => {
    try {
      return readdirSync(path).filter((name) => !name.startsWith("."));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  return list(root).flatMap((owner) =>
    list(join(root, owner)).flatMap((name) =>
      list(join(root, owner, name))
        .filter((commit) => /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(commit))
        .map((commit) => ({
          repository: `${owner}/${name}`,
          commit,
          path: join(root, owner, name, commit),
        })),
    ),
  );
}

export function publishRunnerHelperRepository(
  spool: RunnerSpool,
  executionId: string,
  input: { repository: string; commit: string; snapshot: string },
): string {
  const path = join(helperRepositoryJob(spool, executionId, input.repository), input.repository);
  if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(input.commit))
    throw new Error("Invalid helper repository commit");
  if (process.getuid?.() !== spool.runnerUid) throw new Error("Only the runner may publish jobs");
  const opened: number[] = [openRoot(spool)];
  try {
    for (const name of [executionId, "repositories", ...input.repository.split("/")]) {
      const child = `/proc/self/fd/${opened.at(-1)}/${name}`;
      let created = false;
      try {
        mkdirSync(child, { mode: 0o750 });
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const fd = openDirectory(child);
      opened.push(fd);
      if (created) {
        fchownSync(fd, spool.runnerUid, spool.agentGid);
        fchmodSync(fd, 0o750);
      }
      validateDirectory(fd, spool);
    }
    const parent = opened.at(-1)!;
    if (readdirSync(`/proc/self/fd/${parent}`).includes(input.commit))
      return join(path, input.commit);
    const staging = `.${input.commit}.${randomUUID()}`;
    const source = openAbsoluteDirectory(input.snapshot);
    let target: number | undefined;
    try {
      mkdirSync(`/proc/self/fd/${parent}/${staging}`, { mode: 0o750 });
      target = openDirectory(`/proc/self/fd/${parent}/${staging}`);
      fchownSync(target, spool.runnerUid, spool.agentGid);
      fchmodSync(target, 0o750);
      snapshotTree(source, spool, false, target);
      fsyncSync(target);
      renameSync(`/proc/self/fd/${parent}/${staging}`, `/proc/self/fd/${parent}/${input.commit}`);
    } catch (error) {
      rmSync(`/proc/self/fd/${parent}/${staging}`, { recursive: true, force: true });
      throw error;
    } finally {
      closeSync(source);
      if (target !== undefined) closeSync(target);
    }
    return join(path, input.commit);
  } finally {
    for (const fd of opened) closeSync(fd);
  }
}

/**
 * The session snapshot bundle Paws sent for a moved run, or undefined when the runner could not
 * download it. The worker checks its sha256 against the signed command before unpacking.
 */
export function runnerSessionBundlePath(
  spool: RunnerSpool,
  executionId: string,
): string | undefined {
  const job = readRunnerJob(spool, executionId);
  if (job.command.type !== "run" || !job.command.restoreSession) return undefined;
  const path = join(spool.root, executionId, SESSION_BUNDLE_FILE);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== spool.runnerUid ||
      info.gid !== spool.agentGid ||
      (info.mode & 0o7777) !== 0o640 ||
      info.size > SESSION_BUNDLE_MAX_BYTES
    )
      throw new Error("Unsafe runner session bundle");
  } finally {
    closeSync(fd);
  }
  return path;
}

export function runnerJobDirectory(spool: RunnerSpool, executionId: string): string {
  readRunnerJob(spool, executionId);
  return join(spool.root, executionId);
}

export function publishRunnerJob(
  spool: RunnerSpool,
  input: RunnerJob,
  options: {
    repositoryBundle?: string;
    repositoryBlobs?: string;
    repositorySnapshot?: string;
    inputFiles?: readonly Uint8Array[];
    promptContext?: Uint8Array;
    /** A downloaded session snapshot for a run command that carries `restoreSession`. */
    sessionBundle?: string;
    retroInputs?: { digest: Uint8Array; prompt: Uint8Array };
  } = {},
): RunnerJob {
  const job = RunnerJobSchema.parse(input);
  const retroInputs =
    options.retroInputs === undefined
      ? undefined
      : {
          digest: Buffer.from(options.retroInputs.digest),
          prompt: Buffer.from(options.retroInputs.prompt),
        };
  const retro = job.command.type === "retro" ? job.command : undefined;
  if (
    (retro !== undefined) !== (retroInputs !== undefined) ||
    (retro &&
      retroInputs &&
      (["digest", "prompt"] as const).some(
        (kind) =>
          retroInputs[kind].length !== retro[kind].sizeBytes ||
          inputHash(retroInputs[kind]) !== retro[kind].sha256,
      ))
  )
    throw new Error("Runner retro inputs must match the signed command");
  const descriptors = inputDescriptors(job);
  const inputFiles = (options.inputFiles ?? []).map((bytes) => Buffer.from(bytes));
  const promptContext =
    options.promptContext === undefined ? undefined : Buffer.from(options.promptContext);
  if (
    inputFiles.length !== descriptors.files.length ||
    inputFiles.some(
      (bytes, index) =>
        bytes.length !== descriptors.files[index]!.sizeBytes ||
        inputHash(bytes) !== descriptors.files[index]!.sha256,
    )
  )
    throw new Error("Runner input files must match signed job");
  if (
    Boolean(descriptors.context) !== (promptContext !== undefined) ||
    (descriptors.context &&
      promptContext &&
      (promptContext.length !== descriptors.context.sizeBytes ||
        inputHash(promptContext) !== descriptors.context.sha256 ||
        !Buffer.from(promptContext.toString("utf8"), "utf8").equals(promptContext)))
  )
    throw new Error("Runner prompt context must match signed job");
  const needsBundle = carriesBundle(job.command);
  if (needsBundle !== (options.repositoryBundle !== undefined))
    throw new Error("Repository bundle must match job type");
  if (options.repositoryBlobs !== undefined && options.repositoryBundle === undefined)
    throw new Error("Repository blobs need a repository bundle");
  const needsSnapshot = job.command.type === "task" && job.command.repository !== undefined;
  if (needsSnapshot !== (options.repositorySnapshot !== undefined))
    throw new Error("Repository snapshot must match task context");
  if (
    options.sessionBundle !== undefined &&
    (job.command.type !== "run" || !job.command.restoreSession)
  )
    throw new Error("Session bundle must match a restoring run");
  if (process.getuid?.() !== spool.runnerUid) throw new Error("Only the runner may publish jobs");
  const root = openRoot(spool);
  let directory: number | undefined;
  let staging: string | undefined;
  try {
    const path = `/proc/self/fd/${root}/${job.executionId}`;
    let existingDirectory: number | undefined;
    try {
      existingDirectory = openDirectory(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      journalCaught(
        error,
        "spool.publishRunnerJob.openDirectory",
        null,
        "optional file may be absent",
      );
    }
    if (existingDirectory !== undefined) {
      try {
        validateDirectory(existingDirectory, spool);
        const existing = readJob(existingDirectory, spool, job.executionId);
        if (JSON.stringify(existing) !== JSON.stringify(job))
          throw new Error("Runner job already exists");
        if (options.repositoryBundle !== undefined) {
          const source = openBundleSource(options.repositoryBundle, spool);
          let stored: number | undefined;
          try {
            stored = openSync(
              `/proc/self/fd/${existingDirectory}/repository.bundle`,
              constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
            );
            validateBundle(stored, spool);
            if (bundleHash(source) !== bundleHash(stored))
              throw new Error("Runner repository bundle already exists with different content");
          } finally {
            closeSync(source);
            if (stored !== undefined) closeSync(stored);
          }
        }
        if (options.repositoryBlobs !== undefined) {
          const source = openBundleSource(options.repositoryBlobs, spool);
          const stored = openOptional(
            `/proc/self/fd/${existingDirectory}/${REPOSITORY_BLOBS_FILE}`,
          );
          try {
            if (stored === undefined || bundleHash(source) !== bundleHash(stored))
              throw new Error("Runner repository blobs already exist with different content");
          } finally {
            closeSync(source);
            if (stored !== undefined) closeSync(stored);
          }
        }
        if (options.repositorySnapshot !== undefined) {
          const source = openAbsoluteDirectory(options.repositorySnapshot);
          try {
            if (snapshotTree(source, spool, false) !== taskRepository(existingDirectory, spool))
              throw new Error("Task repository already exists with different content");
          } finally {
            closeSync(source);
          }
        }
        return existing;
      } finally {
        closeSync(existingDirectory);
      }
    }
    staging = `/proc/self/fd/${root}/.${job.executionId}.${randomUUID()}`;
    mkdirSync(staging, { mode: 0o700 });
    directory = openDirectory(staging);
    fchownSync(directory, spool.runnerUid, spool.agentGid);
    fchmodSync(directory, 0o700);
    const copy = (from: string, name: string, limit: number, validate: (fd: number) => void) => {
      const source = openBundleSource(from, spool, limit);
      try {
        const destination = `/proc/self/fd/${directory}/${name}`;
        const bundle = openSync(
          destination,
          constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          fchownSync(bundle, spool.runnerUid, spool.agentGid);
          fchmodSync(bundle, 0o640);
          const chunk = Buffer.alloc(65_536);
          let total = 0;
          while (true) {
            const count = readSync(source, chunk, 0, chunk.length, total);
            if (count === 0) break;
            total += count;
            if (total > limit) throw new Error("Runner bundle exceeds size limit");
            let written = 0;
            while (written < count) written += writeSync(bundle, chunk, written, count - written);
          }
          validate(bundle);
          fsyncSync(bundle);
        } finally {
          closeSync(bundle);
        }
      } finally {
        closeSync(source);
      }
    };
    if (options.repositoryBundle !== undefined)
      copy(options.repositoryBundle, "repository.bundle", 536_870_912, (fd) =>
        validateBundle(fd, spool),
      );
    if (options.repositoryBlobs !== undefined)
      copy(options.repositoryBlobs, REPOSITORY_BLOBS_FILE, 536_870_912, (fd) =>
        validateBundle(fd, spool),
      );
    if (options.sessionBundle !== undefined)
      copy(options.sessionBundle, SESSION_BUNDLE_FILE, SESSION_BUNDLE_MAX_BYTES, () => undefined);
    if (options.repositorySnapshot !== undefined) {
      const source = openAbsoluteDirectory(options.repositorySnapshot);
      let target: number | undefined;
      try {
        const snapshotPath = `/proc/self/fd/${directory}/repository`;
        mkdirSync(snapshotPath, { mode: 0o750 });
        target = openDirectory(snapshotPath);
        fchownSync(target, spool.runnerUid, spool.agentGid);
        fchmodSync(target, 0o750);
        snapshotTree(source, spool, false, target);
        fsyncSync(target);
      } finally {
        closeSync(source);
        if (target !== undefined) closeSync(target);
      }
    }
    const blobs = inputFiles.map((bytes, id) => ({ name: `input-${id}.bytes`, bytes }));
    if (promptContext !== undefined) blobs.push({ name: "prompt.bytes", bytes: promptContext });
    if (retroInputs !== undefined)
      blobs.push(
        { name: RETRO_BLOBS.digest, bytes: retroInputs.digest },
        { name: RETRO_BLOBS.prompt, bytes: retroInputs.prompt },
      );
    for (const blob of blobs) {
      const fd = openSync(
        `/proc/self/fd/${directory}/${blob.name}`,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        fchownSync(fd, spool.runnerUid, spool.agentGid);
        fchmodSync(fd, 0o640);
        writeFileSync(fd, blob.bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    const file = openSync(
      `/proc/self/fd/${directory}/job.json`,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o640,
    );
    try {
      fchownSync(file, spool.runnerUid, spool.agentGid);
      fchmodSync(file, 0o640);
      writeFileSync(file, JSON.stringify(job));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    fsyncSync(directory);
    fchmodSync(directory, 0o750);
    validateDirectory(directory, spool);
    fsyncSync(directory);
    renameSync(staging, path);
    staging = undefined;
    fsyncSync(root);
    return job;
  } finally {
    if (directory !== undefined) closeSync(directory);
    if (staging !== undefined) rmSync(staging, { recursive: true, force: true });
    closeSync(root);
  }
}
