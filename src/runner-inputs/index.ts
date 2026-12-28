import { openSecret, sealSecret } from "../credentials";
import { journalCaught } from "../journal";
import { readBoundedJson } from "../webhook-body";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import {
  RUN_SECRET_MIME,
  RUNNER_INPUT_CHUNK_BYTES,
  RUNNER_PROMPT_CONTEXT_MAX_BYTES,
  RunnerPromptContextSchema,
  type RunnerPromptContext,
  RUNNER_INPUT_MAX_BYTES,
  RunnerInputFilesSchema,
  type RunnerInputFile,
} from "../runner-protocol";
import { RunnerWorkFencedError, runnerFailureStatus, type RunnerWork } from "../runner-work";
import {
  missingRunFileObject,
  SealedRunnerFileConflictError,
  type SealedRunnerFiles,
} from "../run-files";

export class RunnerInputStorageError extends Error {}
export type RunnerInputSource = { path: string; mimeType: string; bytes: Uint8Array };
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const contextRequestSchema = z.strictObject({
  commandId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  offset: z.number().int().min(0).max(RUNNER_PROMPT_CONTEXT_MAX_BYTES),
});
const requestSchema = contextRequestSchema.extend({
  fileId: z.number().int().min(0).max(21),
  offset: z.number().int().min(0).max(RUNNER_INPUT_MAX_BYTES),
});
function privateFile(path: string, limit: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.uid !== process.getuid!() ||
      (info.mode & 0o7777) !== 0o600 ||
      info.size > limit
    )
      throw new Error("Unsafe runner input file");
    const bytes = readFileSync(fd);
    if (bytes.length > limit) throw new Error("Runner input exceeds limit");
    if (info.nlink !== 1) {
      const prefix = `${basename(path)}.`;
      for (const name of readdirSync(dirname(path))) {
        if (!name.startsWith(prefix) || !/^[a-f0-9-]{36}$/.test(name.slice(prefix.length)))
          continue;
        const temporary = `${dirname(path)}/${name}`;
        const linked = openSync(
          temporary,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const candidate = fstatSync(linked);
          if (candidate.dev === info.dev && candidate.ino === info.ino) rmSync(temporary);
        } finally {
          closeSync(linked);
        }
      }
      if (fstatSync(fd).nlink !== 1) throw new Error("Unsafe runner input links");
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}
function immutable(path: string, bytes: Buffer, matches?: (stored: Buffer) => boolean) {
  const temporary = `${path}.${randomUUID()}`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    try {
      linkSync(temporary, path);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        !(matches
          ? matches(privateFile(path, bytes.length))
          : privateFile(path, bytes.length).equals(bytes))
      )
        throw new Error("Runner input is immutable", { cause: error });
      journalCaught(error, "runner-inputs.immutable.linkSync", null, "path may already exist");
    }
  } finally {
    closeSync(fd);
    rmSync(temporary, { force: true });
  }
}
function storage<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (
      ["EIO", "ENOSPC", "EBUSY", "EMFILE", "ENFILE", "ENOENT"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw new RunnerInputStorageError("Runner input storage is unavailable");
    throw error;
  }
}
export function createRunnerInputStore(options: {
  root: string;
  work: RunnerWork;
  remote?: SealedRunnerFiles;
  secretsDir?: string;
}) {
  if (!isAbsolute(options.root)) throw new Error("Runner input root must be absolute");
  mkdirSync(options.root, { recursive: true, mode: 0o700 });
  function directory(commandId: string) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(commandId))
      throw new Error("Invalid runner command ID");
    const fd = openSync(
      options.root,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      const info = fstatSync(fd);
      if (info.uid !== process.getuid!() || (info.mode & 0o7777) !== 0o700)
        throw new Error("Unsafe runner input root");
      const path = `/proc/self/fd/${fd}/${hash(commandId)}`;
      mkdirSync(path, { recursive: true, mode: 0o700 });
      const child = openSync(
        path,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        const childInfo = fstatSync(child);
        if (childInfo.uid !== process.getuid!() || (childInfo.mode & 0o7777) !== 0o700)
          throw new Error("Unsafe runner input directory");
        fsyncSync(fd);
        return child;
      } catch (error) {
        closeSync(child);
        throw error;
      }
    } finally {
      closeSync(fd);
    }
  }
  function range(offset: number, file: { sizeBytes: number }) {
    if (
      offset % RUNNER_INPUT_CHUNK_BYTES !== 0 ||
      offset > file.sizeBytes ||
      (offset > 0 && offset === file.sizeBytes)
    )
      throw new Error("Invalid runner input range");
  }
  function objectKey(runId: string, commandId: string, name: string, index: number) {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(runId) ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(commandId)
    )
      throw new Error("Invalid runner command ID");
    return `runner-inputs/${runId}/${commandId}/${name}/${index}`;
  }
  async function put(
    remote: SealedRunnerFiles,
    file: { runId: string; commandId: string; name: string; digest: string },
    bytes: Buffer,
  ) {
    const count = Math.max(1, Math.ceil(bytes.length / RUNNER_INPUT_CHUNK_BYTES));
    for (let index = 0; index < count; index++) {
      const start = index * RUNNER_INPUT_CHUNK_BYTES;
      try {
        await remote.write(
          objectKey(file.runId, file.commandId, file.name, index),
          { ...file, kind: "input" },
          bytes.subarray(start, start + RUNNER_INPUT_CHUNK_BYTES),
        );
      } catch (error) {
        if (error instanceof SealedRunnerFileConflictError)
          throw new Error("Runner input is immutable", { cause: error });
        journalCaught(error, "runner-inputs.put.write", null);
        throw new RunnerInputStorageError("Runner input storage is unavailable");
      }
    }
  }
  async function remoteChunk(
    access: { runId: string },
    commandId: string,
    name: string,
    offset: number,
    file: { sizeBytes: number; sha256: string },
  ) {
    if (!options.remote) return null;
    range(offset, file);
    const key = objectKey(access.runId, commandId, name, offset / RUNNER_INPUT_CHUNK_BYTES);
    let bytes: Buffer;
    try {
      bytes = await options.remote.read(key, file.sha256);
    } catch (error) {
      if (missingRunFileObject(error)) return null;
      journalCaught(error, "runner-inputs.remoteChunk.read", null);
      throw new RunnerInputStorageError("Runner input storage is unavailable");
    }
    if (bytes.length !== Math.min(RUNNER_INPUT_CHUNK_BYTES, file.sizeBytes - offset))
      throw new RunnerInputStorageError("Runner input storage is unavailable");
    return bytes;
  }
  function readChunk(
    commandId: string,
    offset: number,
    file: { sizeBytes: number; sha256: string },
    names: { bytes: string; metadata: string; expected: unknown; limit: number; sealed?: boolean },
  ) {
    range(offset, file);
    return storage(() => {
      const fd = directory(commandId);
      try {
        const root = `/proc/self/fd/${fd}`;
        if (
          !privateFile(`${root}/${names.metadata}`, 262144).equals(
            Buffer.from(JSON.stringify(names.expected)),
          )
        )
          throw new Error("Runner input manifest changed");
        const stored = privateFile(
          `${root}/${names.bytes}`,
          names.sealed ? names.limit * 2 : names.limit,
        );
        const contents = names.sealed
          ? Buffer.from(
              openSecret(
                options.secretsDir!,
                "runner-input:" + commandId + ":" + names.bytes,
                stored.toString(),
              ),
            )
          : stored;
        if (contents.length !== file.sizeBytes || hash(contents) !== file.sha256)
          throw new RunnerInputStorageError("Runner input storage is unavailable");
        return contents.subarray(offset, offset + RUNNER_INPUT_CHUNK_BYTES);
      } finally {
        closeSync(fd);
      }
    });
  }
  const api = {
    async stagePrompt(
      commandId: string,
      prompt: string,
      runId?: string,
    ): Promise<RunnerPromptContext> {
      if (typeof prompt !== "string" || Buffer.byteLength(prompt) > RUNNER_PROMPT_CONTEXT_MAX_BYTES)
        throw new Error("Runner prompt context exceeds limit");
      const bytes = Buffer.from(prompt, "utf8");
      if (bytes.toString("utf8") !== prompt) throw new Error("Invalid runner prompt context UTF-8");
      const manifest = RunnerPromptContextSchema.parse({
        sizeBytes: bytes.length,
        sha256: hash(bytes),
      });
      if (options.remote && runId) {
        await put(
          options.remote,
          { runId, commandId, name: "prompt", digest: manifest.sha256 },
          bytes,
        );
        return manifest;
      }
      return storage(() => {
        const fd = directory(commandId);
        try {
          const root = `/proc/self/fd/${fd}`;
          immutable(`${root}/prompt.bytes`, bytes);
          immutable(`${root}/prompt.json`, Buffer.from(JSON.stringify(manifest)));
          fsyncSync(fd);
          return manifest;
        } finally {
          closeSync(fd);
        }
      });
    },
    async migrateLocal(commands: readonly { id: string; runId: string }[]) {
      const remote = options.remote;
      if (!remote) return 0;
      const present = new Set(readdirSync(options.root));
      let moved = 0;
      for (const command of commands) {
        const folder = hash(command.id);
        if (!present.has(folder)) continue;
        try {
          const staged = storage(() => {
            const fd = directory(command.id);
            try {
              const root = `/proc/self/fd/${fd}`;
              const names = readdirSync(root);
              const files: { name: string; digest: string; bytes: Buffer }[] = [];
              if (names.includes("manifest.json"))
                for (const file of RunnerInputFilesSchema.parse(
                  JSON.parse(privateFile(`${root}/manifest.json`, 262144).toString("utf8")),
                ))
                  files.push({
                    name: String(file.id),
                    digest: file.sha256,
                    bytes:
                      file.mimeType === RUN_SECRET_MIME
                        ? Buffer.from(
                            openSecret(
                              options.secretsDir!,
                              "runner-input:" + command.id + ":" + file.id + ".bytes",
                              privateFile(
                                `${root}/${file.id}.bytes`,
                                RUNNER_INPUT_MAX_BYTES * 2,
                              ).toString(),
                            ),
                          )
                        : privateFile(`${root}/${file.id}.bytes`, RUNNER_INPUT_MAX_BYTES),
                  });
              if (names.includes("prompt.json"))
                files.push({
                  name: "prompt",
                  digest: RunnerPromptContextSchema.parse(
                    JSON.parse(privateFile(`${root}/prompt.json`, 262144).toString("utf8")),
                  ).sha256,
                  bytes: privateFile(`${root}/prompt.bytes`, RUNNER_PROMPT_CONTEXT_MAX_BYTES),
                });
              if (files.some((file) => hash(file.bytes) !== file.digest))
                throw new Error("Runner input changed");
              return files;
            } finally {
              closeSync(fd);
            }
          });
          for (const file of staged)
            await put(
              remote,
              { runId: command.runId, commandId: command.id, name: file.name, digest: file.digest },
              file.bytes,
            );
          rmSync(join(options.root, folder), { recursive: true, force: true });
          moved++;
        } catch (error) {
          journalCaught(error, "runner-inputs.migrateLocal", null);
        }
      }
      return moved;
    },
    async readContext(
      access: { runnerId: string; runId: string; token: string },
      raw: z.infer<typeof contextRequestSchema>,
    ) {
      const input = contextRequestSchema.parse(raw);
      const authorize = async () => {
        const { command } = await options.work.authorizeAsync({
          ...access,
          generation: input.generation,
        });
        if (
          (command.type !== "run" && command.type !== "review" && command.type !== "task") ||
          command.id !== input.commandId ||
          !command.promptContext
        )
          throw new RunnerWorkFencedError("Runner prompt context assignment changed");
        return command.promptContext;
      };
      const manifest = await authorize();
      const bytes =
        (await remoteChunk(access, input.commandId, "prompt", input.offset, manifest)) ??
        readChunk(input.commandId, input.offset, manifest, {
          bytes: "prompt.bytes",
          metadata: "prompt.json",
          expected: manifest,
          limit: RUNNER_PROMPT_CONTEXT_MAX_BYTES,
        });
      if (JSON.stringify(await authorize()) !== JSON.stringify(manifest))
        throw new RunnerWorkFencedError("Runner prompt context assignment changed");
      return {
        commandId: input.commandId,
        offset: input.offset,
        sha256: hash(bytes),
        data: bytes.toString("base64"),
      };
    },
    async stage(
      commandId: string,
      files: readonly RunnerInputSource[],
      runId?: string,
    ): Promise<RunnerInputFile[]> {
      if (
        files.length > 22 ||
        files.reduce((total, file) => total + file.bytes.byteLength, 0) > RUNNER_INPUT_MAX_BYTES
      )
        throw new Error("Runner input exceeds limit");
      if (
        files.some((f) => f.mimeType === RUN_SECRET_MIME) &&
        !options.secretsDir &&
        (!options.remote || !runId)
      )
        throw new Error("Run secrets require sealed runner storage.");
      const snapshots = files.map((file) => ({
        path: file.path,
        mimeType: file.mimeType,
        bytes: Buffer.from(file.bytes),
      }));
      const manifest = RunnerInputFilesSchema.parse(
        snapshots.map((file, id) => ({
          id,
          path: file.path,
          mimeType: file.mimeType,
          sizeBytes: file.bytes.byteLength,
          sha256: hash(file.bytes),
        })),
      );
      if (options.remote && runId) {
        for (const file of manifest)
          await put(
            options.remote,
            { runId, commandId, name: String(file.id), digest: file.sha256 },
            snapshots[file.id]!.bytes,
          );
        return manifest;
      }
      return storage(() => {
        const fd = directory(commandId);
        try {
          const root = `/proc/self/fd/${fd}`;
          for (const file of manifest) {
            const bytes = snapshots[file.id]!.bytes;
            const sealed = file.mimeType === RUN_SECRET_MIME;
            const path = `${root}/${file.id}.bytes`;
            if (!sealed) {
              immutable(path, bytes);
              continue;
            }
            // Why: A fresh envelope changes on retry. The private bytes still have to match exactly.
            const name = "runner-input:" + commandId + ":" + file.id + ".bytes";
            const dir = options.secretsDir!;
            immutable(path, Buffer.from(sealSecret(dir, name, bytes.toString())), (stored) =>
              Buffer.from(openSecret(dir, name, stored.toString())).equals(bytes),
            );
          }
          immutable(`${root}/manifest.json`, Buffer.from(JSON.stringify(manifest)));
          fsyncSync(fd);
          return manifest;
        } finally {
          closeSync(fd);
        }
      });
    },
    async read(
      access: { runnerId: string; runId: string; token: string },
      raw: z.infer<typeof requestSchema>,
    ) {
      const input = requestSchema.parse(raw);
      const authorize = async () => {
        const { command } = await options.work.authorizeAsync({
          ...access,
          generation: input.generation,
        });
        if (
          (command.type !== "run" &&
            command.type !== "review" &&
            command.type !== "task" &&
            command.type !== "checks") ||
          command.id !== input.commandId ||
          !command.inputFiles
        )
          throw new RunnerWorkFencedError("Runner input assignment changed");
        return command.inputFiles;
      };
      const manifest = await authorize();
      const file = manifest[input.fileId];
      if (!file) throw new Error("Invalid runner input range");
      const bytes =
        (await remoteChunk(access, input.commandId, String(file.id), input.offset, file)) ??
        readChunk(input.commandId, input.offset, file, {
          bytes: `${file.id}.bytes`,
          metadata: "manifest.json",
          sealed: file.mimeType === RUN_SECRET_MIME,
          expected: manifest,
          limit: RUNNER_INPUT_MAX_BYTES,
        });
      if (JSON.stringify(await authorize()) !== JSON.stringify(manifest))
        throw new RunnerWorkFencedError("Runner input assignment changed");
      return {
        commandId: input.commandId,
        fileId: file.id,
        offset: input.offset,
        sha256: hash(bytes),
        data: bytes.toString("base64"),
      };
    },
    async fetch(request: Request, runnerId: string): Promise<Response | null> {
      const match = /^\/v1\/runs\/([^/]+)\/(inputs|context)\/read$/.exec(
        new URL(request.url).pathname,
      );
      if (!match) return null;
      try {
        const authorization = request.headers.get("authorization");
        if (
          request.method !== "POST" ||
          !authorization ||
          !/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization) ||
          request.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "application/json"
        )
          throw new Error("Runner input grant and JSON are required");
        const input = await readBoundedJson(request, 4096);
        const access = {
          runnerId,
          runId: decodeURIComponent(match[1]!),
          token: authorization.slice(7),
        };
        return Response.json(
          match[2] === "context"
            ? await api.readContext(access, contextRequestSchema.parse(input))
            : await api.read(access, requestSchema.parse(input)),
          { headers: { "cache-control": "no-store" } },
        );
      } catch (error) {
        journalCaught(error, "runner-inputs.fetch.get", null);
        return Response.json(
          { error: "Runner input request failed" },
          {
            status: error instanceof RunnerInputStorageError ? 503 : runnerFailureStatus(error),
            headers: { "cache-control": "no-store" },
          },
        );
      }
    },
  };
  return api;
}
export type RunnerInputStore = ReturnType<typeof createRunnerInputStore>;
