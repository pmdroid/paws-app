import { journalCaught } from "../journal";
import { chmodSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { randomBytes } from "node:crypto";
import { openDatabase } from "../runner-journal";
import { eq, inArray, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createRetroStore } from "./retro-ddl";
import { retroExecution } from "./retro-schema";
import { RunnerRequestError, type RunnerDaemon } from "../runner-daemon";
import {
  createDirectWorkerSupervisor,
  publishRunnerJob,
  readRunnerCredentials,
  readRunnerResultFile,
  type RunnerBrokerClient,
  type RunnerResults,
  type RunnerSpool,
} from "../runner-execution";
import type { RunnerAgentUser } from "../runner-protocol";
import {
  RunnerRetroCommandSchema,
  RunnerRetroResultSchema,
  type RunnerRetroCommand,
  type RunnerRetroInputRequest,
  type RunnerRetroResult,
} from "../runner-protocol";
import { downloadRetroInput, RETRO_RESULT_FILE } from "../runner-worker";
import { publishRunnerAnswer, readRunnerAnswer, RunnerAnswerSchema } from "../runner-answers";

type Row = typeof retroExecution.$inferSelect;
type Phase = Row["phase"];

export type RunnerRetroDaemon = Pick<
  RunnerDaemon,
  | "status"
  | "pollRetroCommands"
  | "acknowledgeRetroCommand"
  | "retroInput"
  | "postRetroResult"
  | "releaseRetroCommand"
> &
  Partial<
    Pick<
      RunnerDaemon,
      "credentialRecipient" | "carriesCredential" | "restoreCredentials" | "returnCredentials"
    >
  >;

export const RUNNER_RETRO_RUNTIME_TIMING = {
  inputTimeoutMs: 120_000,
  outcomeGraceMs: 120_000,
} as const;

function executionId(now: number) {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  let value = BigInt(`0x${bytes.toString("hex")}`);
  let result = "";
  for (let index = 0; index < 26; index++) {
    result = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[Number(value & 31n)] + result;
    value >>= 5n;
  }
  return result;
}

const settled = (error: unknown) =>
  error instanceof RunnerRequestError && error.status >= 400 && error.status < 500;

export async function openRunnerRetroRuntime(options: {
  root: string;
  daemon: RunnerRetroDaemon;
  spool: RunnerSpool;
  results: RunnerResults;
  agentUser?: RunnerAgentUser;
  broker?: RunnerBrokerClient;
  now?: () => number;
  onError?: (error: Error) => void;
}) {
  if (!isAbsolute(options.root) || options.daemon.status().phase !== "paired")
    throw new Error("Paired runner and absolute retro root are required");
  const info = statSync(options.root);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700)
    throw new Error("Runner retro root must be private");
  const path = join(options.root, "retro.db");
  const db = openDatabase(path);
  chmodSync(path, 0o600);
  createRetroStore(db);
  const q = drizzle(db);
  const broker =
    options.broker ??
    createDirectWorkerSupervisor({
      stateRoot: join(options.root, "workers"),
      spool: options.spool,
      results: options.results,
      agentUser: options.agentUser,
      restoreCredentials: (id) => options.daemon.restoreCredentials?.(id),
    });
  const now = options.now ?? Date.now;
  const report = (error: unknown) =>
    options.onError?.(error instanceof Error ? error : new Error("Runner retro operation failed"));
  const phase = (id: string, next: Phase, result?: RunnerRetroResult) =>
    q
      .update(retroExecution)
      .set({ phase: next, ...(result === undefined ? {} : { result: JSON.stringify(result) }) })
      .where(eq(retroExecution.id, id))
      .run();
  const commandOf = (row: Row): RunnerRetroCommand =>
    RunnerRetroCommandSchema.parse(JSON.parse(row.payload));

  function recordedResult(row: Row, command: RunnerRetroCommand): RunnerRetroResult | null {
    let raw: Buffer;
    try {
      raw = readRunnerResultFile(options.results, row.id, RETRO_RESULT_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const result = RunnerRetroResultSchema.parse(JSON.parse(raw.toString("utf8")));
    if (result.executionId !== row.id || result.commandId !== command.id)
      throw new Error("Runner retro result identity mismatch");
    return result;
  }

  const carries = (command: RunnerRetroCommand) =>
    options.daemon.carriesCredential?.(command.id) === true;

  async function settleTurn(row: Row, command: RunnerRetroCommand) {
    await broker.stop(row.id);
    broker.discard?.(row.id);
    if (carries(command))
      options.daemon.returnCredentials?.(
        command.id,
        row.id,
        readRunnerCredentials(options.results, row.id),
      );
    const result = recordedResult(row, command);
    if (result) phase(row.id, "reporting", result);
    else phase(row.id, "releasing");
  }

  try {
    for (const row of q
      .select()
      .from(retroExecution)
      .where(inArray(retroExecution.phase, ["preparing", "running"]))
      .orderBy(sql`rowid`)
      .all())
      await settleTurn(row, commandOf(row));
    await broker.sweep?.();
  } catch (error) {
    db.close();
    throw error;
  }

  let closed = false;
  let ticking: Promise<void> | undefined;

  async function deliver(row: Row, command: RunnerRetroCommand) {
    try {
      if (row.phase === "reporting")
        await options.daemon.postRetroResult(
          RunnerRetroResultSchema.parse(JSON.parse(row.result!)),
        );
      else await options.daemon.releaseRetroCommand(command.id);
    } catch (error) {
      if (!settled(error)) throw error;
      journalCaught(error, "runner-retro-runtime.report.refused", null);
    }
    phase(row.id, "complete");
  }

  const reread = (id: string) =>
    q.select().from(retroExecution).where(eq(retroExecution.id, id)).get()!;

  const relayed = new Set<string>();

  async function relayTranscripts(row: Row, command: RunnerRetroCommand) {
    if (!command.transcripts) return;
    let raw: Buffer;
    try {
      raw = readRunnerResultFile(options.results, row.id, "events.jsonl");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const line of raw.toString("utf8").split("\n")) {
      if (!line.endsWith("}")) continue;
      const event = JSON.parse(line) as Record<string, unknown>;
      if (event.type !== "retro_transcript" || typeof event.requestId !== "string") continue;
      const requestId = event.requestId;
      if (relayed.has(requestId) || readRunnerAnswer(options.spool, row.id, requestId)) continue;
      relayed.add(requestId);
      let answer: string;
      try {
        const range = await options.daemon.retroInput({
          commandId: command.id,
          workspaceId: command.workspaceId,
          retroId: command.retroId,
          attempt: command.attempt,
          kind: "transcript",
          runId: event.runId as string,
          generation: event.generation as number,
          offset: event.offset as number,
          limit: event.limit as number,
        });
        answer = JSON.stringify({ range });
        if (answer.length > RunnerAnswerSchema.shape.answer.maxLength!)
          answer = JSON.stringify({
            error: "This range is too large to deliver. Ask for a smaller limit.",
          });
      } catch (error) {
        journalCaught(error, "runner-retro-runtime.relayTranscripts", null);
        answer = JSON.stringify({
          error:
            error instanceof RunnerRequestError && error.reason
              ? error.reason
              : "Paws could not serve the transcript.",
        });
      }
      publishRunnerAnswer(options.spool, row.id, { requestId, answer });
    }
  }

  async function advance(row: Row) {
    const command = commandOf(row);
    if (row.phase === "running") await relayTranscripts(row, command);
    if (row.phase === "preparing") {
      await settleTurn(row, command);
      row = reread(row.id);
    } else if (row.phase === "running") {
      const deadline =
        (row.startedAt ?? now()) +
        command.executionLimit.activeMinutes * 60_000 +
        RUNNER_RETRO_RUNTIME_TIMING.outcomeGraceMs;
      if (!recordedResult(row, command) && broker.alive?.(row.id) !== false && now() <= deadline)
        return;
      await settleTurn(row, command);
      row = reread(row.id);
    }
    if (row.phase === "reporting" || row.phase === "releasing") await deliver(row, command);
  }

  async function admit(command: RunnerRetroCommand) {
    const id = executionId(now());
    q.insert(retroExecution)
      .values({ id, commandId: command.id, payload: JSON.stringify(command), phase: "preparing" })
      .run();
    try {
      await options.daemon.acknowledgeRetroCommand(command.id);
    } catch (error) {
      if (!settled(error)) {
        phase(id, "releasing");
        throw error;
      }
      journalCaught(error, "runner-retro-runtime.admit.acknowledge", null);
      phase(id, "releasing");
      return;
    }
    try {
      const signal = AbortSignal.timeout(RUNNER_RETRO_RUNTIME_TIMING.inputTimeoutMs);
      const fetchInput = (request: RunnerRetroInputRequest) => options.daemon.retroInput(request);
      const digest = await downloadRetroInput(command, "digest", fetchInput, signal);
      const prompt = await downloadRetroInput(command, "prompt", fetchInput, signal);
      if (closed) throw new Error("Runner retro runtime is closed");
      options.daemon.restoreCredentials?.(command.id);
      const recipient = carries(command) ? options.daemon.credentialRecipient?.() : undefined;
      publishRunnerJob(
        options.spool,
        {
          executionId: id,
          command,
          ...(recipient ? { credentials: { certificate: recipient } } : {}),
        },
        { retroInputs: { digest, prompt } },
      );
      const receipt = await broker.start(id);
      if (receipt.alreadyAdmitted)
        throw new Error("Runner execution identity was already consumed");
      q.update(retroExecution)
        .set({ phase: "running", startedAt: now() })
        .where(eq(retroExecution.id, id))
        .run();
    } catch (error) {
      journalCaught(error, "runner-retro-runtime.admit.start", null);
      report(error);
      try {
        await broker.stop(id);
        phase(id, "releasing");
      } catch (stopError) {
        journalCaught(stopError, "runner-retro-runtime.admit.stop", null);
        report(stopError);
      }
    }
  }

  async function step() {
    for (const row of q
      .select()
      .from(retroExecution)
      .where(ne(retroExecution.phase, "complete"))
      .orderBy(sql`rowid`)
      .all()) {
      if (closed) return;
      try {
        await advance(row);
      } catch (error) {
        journalCaught(error, "runner-retro-runtime.step.advance", null);
        report(error);
      }
    }
    if (closed) return;
    let commands: RunnerRetroCommand[];
    try {
      ({ commands } = await options.daemon.pollRetroCommands());
    } catch (error) {
      if (error instanceof RunnerRequestError && error.status === 404) {
        journalCaught(error, "runner-retro-runtime.step.poll", null, "Paws has no retro queue");
        return;
      }
      throw error;
    }
    for (const command of commands) {
      if (closed) return;
      const known = q
        .select({ payload: retroExecution.payload })
        .from(retroExecution)
        .where(eq(retroExecution.commandId, command.id))
        .get();
      if (known) {
        if (known.payload !== JSON.stringify(command))
          throw new Error("Runner retro command changed");
        continue;
      }
      if (command.expiresAt <= now()) continue;
      await admit(command);
    }
  }

  return {
    workerLogs: {
      root: join(options.root, "workers"),
      finished(id: string) {
        const row = q
          .select({ phase: retroExecution.phase })
          .from(retroExecution)
          .where(eq(retroExecution.id, id))
          .get();
        if (!row) return undefined;
        return row.phase === "complete" && !broker.alive?.(id);
      },
    },
    status: () => ({
      active: q
        .select({
          executionId: retroExecution.id,
          commandId: retroExecution.commandId,
          phase: retroExecution.phase,
        })
        .from(retroExecution)
        .where(ne(retroExecution.phase, "complete"))
        .orderBy(sql`rowid`)
        .all(),
    }),
    tick() {
      if (closed) return Promise.reject(new Error("Runner retro runtime is closed"));
      ticking ??= step().finally(() => {
        ticking = undefined;
      });
      return ticking;
    },
    async stop() {
      if (closed) return;
      closed = true;
      await Promise.allSettled([ticking]);
      for (const row of q
        .select({ id: retroExecution.id })
        .from(retroExecution)
        .where(inArray(retroExecution.phase, ["preparing", "running"]))
        .all())
        await broker.stop(row.id).catch((error: unknown) => report(error));
      db.close();
    },
  };
}

export type RunnerRetroRuntime = Awaited<ReturnType<typeof openRunnerRetroRuntime>>;
