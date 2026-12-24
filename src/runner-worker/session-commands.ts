import { requireRunnerAgent } from "../runner-protocol";
import { once } from "node:events";
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { accountHomeEnv, resolveAdapter } from "../acp";
import { AGENT_SESSION_MAX_BYTES } from "../agent-sessions";
import type { AgentCommandSession, AgentFileSession, AgentSessionRef } from "../plugins";
import { OwnedProcess } from "../process";
import type { RunnerWorkerOptions } from "./index";
import { SessionStorageFull, storageFull } from "./opencode-execution";
import { sessionCallbacks } from "./session-callback";
import { restoreFileSessionBundle } from "./session-restore";
import { SessionTooLargeError, writeFileSessionBundle } from "./session-snapshot";

const name = "export.json";
const singleFile: AgentFileSession = {
  kind: "files",
  validId: () => true,
  find: () => [name],
  accepts: (path) => path === name,
};

function checkArgs(commands: readonly (readonly string[])[]) {
  if (
    !commands.length ||
    commands.some(
      (args) =>
        !Array.isArray(args) ||
        !args.length ||
        args.some((arg) => typeof arg !== "string" || arg.includes("\0")),
    )
  )
    throw new Error("Invalid session command arguments");
}

async function withCommands<T>(
  options: RunnerWorkerOptions,
  support: AgentCommandSession,
  { home, sessionId, cwd }: AgentSessionRef & { home: string },
  action: (
    directory: string,
    ref: AgentSessionRef,
    run: (
      args: readonly string[],
      output?: number,
      confirmation?: string,
    ) => Promise<number | null>,
  ) => Promise<T>,
) {
  const { command, executionId } = options.job;
  if (command.type !== "run" || !sessionCallbacks()(() => support.validId(sessionId)))
    throw new Error("Invalid command session");
  const program =
    options.sessionProgram ??
    resolveAdapter(
      "implementer",
      {},
      undefined,
      undefined,
      undefined,
      requireRunnerAgent(command.profile.agent),
    ).command;
  if (!isAbsolute(program)) throw new Error("Session program unavailable");
  const directory = mkdtempSync(
    join(options.workRoot, ".paws", "runs", executionId, "tmp", "session-"),
  );
  try {
    return await action(directory, { sessionId, cwd }, async (args, output, confirmation) => {
      const deadline = AbortSignal.timeout(Math.min(60_000, options.sessionCommandMs ?? 60_000));
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      signal.throwIfAborted();
      const child = new OwnedProcess(
        program,
        [...args],
        {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          ...accountHomeEnv(home),
          TMPDIR: directory,
          ...options.openCodeExecution?.env,
        },
        directory,
      );
      let size = 0;
      let failure: unknown;
      try {
        child.stdin?.end();
        let tail = "";
        let full = false;
        child.stderr?.on("data", (chunk: Buffer) => {
          const text = tail + chunk.toString("utf8");
          full ||= storageFull(new Error(text));
          tail = text.slice(-64);
        });
        const closed = once(child, "close", { signal });
        let response = "";
        if (confirmation !== undefined) {
          child.stdout?.on("data", (bytes: Buffer) => {
            size += bytes.length;
            if (size <= 1024) response += bytes.toString("utf8");
          });
        } else if (output === undefined) child.stdout?.resume();
        else
          child.stdout?.on("data", (bytes: Buffer) => {
            if (failure) return;
            try {
              size += bytes.length;
              if (size > AGENT_SESSION_MAX_BYTES) throw new SessionTooLargeError();
              writeFileSync(output, bytes);
            } catch (error) {
              failure = error;
              child.killGroup("SIGKILL");
            }
          });
        await closed;
        if (failure) throw failure;
        if (full && child.exitCode !== 0 && options.openCodeExecution)
          throw new SessionStorageFull();
        if (
          confirmation !== undefined &&
          (child.exitCode !== 0 || size > 1024 || response.trim() !== confirmation)
        )
          throw new Error("Session import was not confirmed");
        return child.exitCode;
      } finally {
        await child.stop(100);
      }
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function exportSession(
  options: RunnerWorkerOptions,
  support: AgentCommandSession,
  target: Parameters<typeof writeFileSessionBundle>[1],
) {
  return withCommands(options, support, target, async (directory, ref, run) => {
    const args = sessionCallbacks()(() => support.exportArgs(ref));
    checkArgs([args]);
    const path = join(directory, name);
    const fd = openSync(path, "wx", 0o600);
    try {
      if ((await run(args, fd)) !== 0 || !statSync(path).size) return null;
    } finally {
      closeSync(fd);
    }
    return writeFileSessionBundle(singleFile, { ...target, home: directory });
  });
}

export async function importSession(
  options: RunnerWorkerOptions,
  support: AgentCommandSession,
  source: Parameters<typeof restoreFileSessionBundle>[1],
) {
  return withCommands(options, support, source, async (directory, ref, run) => {
    await restoreFileSessionBundle(singleFile, {
      ...source,
      home: directory,
      maxUnpackedBytes: AGENT_SESSION_MAX_BYTES,
    });
    const path = join(directory, name);
    if (!statSync(path).size) throw new Error("Empty session export");
    const commands = sessionCallbacks()(() => support.importArgs(ref, path));
    checkArgs(commands);
    const expected = sessionCallbacks()(() => support.importConfirmation?.(ref));
    const execute = async () => {
      for (const [index, args] of commands.entries())
        await run(args, undefined, index === commands.length - 1 ? expected : undefined);
    };
    if (options.openCodeExecution)
      await options.openCodeExecution.admit(statSync(path).size, execute);
    else await execute();
    return { files: [], directories: [] };
  });
}
