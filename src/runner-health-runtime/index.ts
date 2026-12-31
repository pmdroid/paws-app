import { journalCaught, journalRejection } from "../journal";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { errorSummary, ulid } from "../core";
import { z } from "zod";
import { openDatabase, readRunnerToolRequests } from "../runner-journal";
import { publishRunnerAnswer } from "../runner-answers";
import { git, prepareRepositorySnapshot } from "../acp";
import { runGitHubGit } from "../git";
import { eq, notInArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createHealthStore } from "./health-ddl";
import { healthExecution } from "./health-schema";
import { RunnerRequestError, type RunnerDaemon } from "../runner-daemon";
import {
  createWorkerSupervisor,
  publishRunnerHelperRepository,
  publishRunnerJob,
  runnerHelperRepositories,
  readRunnerResultFile,
  type RunnerBrokerClient,
  type RunnerResults,
  type RunnerSpool,
} from "../runner-execution";
import {
  RUNNER_HELPER_REPOSITORIES,
  SIGN_IN_REFUSED,
  runnerCommandAccount,
  RunnerCommandSchema,
  RunnerHealthResultSchema,
  RunnerHelperResultSchema,
  type RunnerCommand,
  type RunnerHealthResult,
  type RunnerHelperResult,
} from "../runner-protocol";

export { heartbeatHealthFailure, helperSandboxFailure } from "./sandbox-readiness";

type Command = Extract<RunnerCommand, { type: "probe" | "login_check" | "helper" }>;
type Entry = {
  unreachable?: boolean;
  renewedUntil?: number;
  id: string;
  command: Command;
  deadline: number;
  result?: RunnerHealthResult | RunnerHelperResult;
  stopped?: Promise<void>;
  interrupted?: boolean;
  running?: boolean;
  pulsing?: Promise<void>;
  repositories?: {
    offset: number;
    requested: Set<string>;
    answered: Set<string>;
    adding?: Promise<void>;
    timer?: ReturnType<typeof setInterval>;
  };
};
const HELPER_REPOSITORY_MS = 120_000;
const WRITE_ERROR = /^(ENOSPC|EDQUOT)$/;
const conversation = (command: Pick<RunnerCommand, "type"> & { purpose?: string }) =>
  command.type === "helper" && command.purpose === "conversation";
const looks = (command: Pick<RunnerCommand, "type"> & { purpose?: string }) =>
  command.type === "helper" && command.purpose === "look";
/* Why: Its answer still counts after Paws was away for a while. */
const outlives = (command: Command) => conversation(command) || looks(command);
const REFUSED = [401, 403, 409, 410];
const RESTARTED = "The runner restarted while the agent worked.";
const worker = z.object({
  executionId: z.string(),
  commandId: z.string(),
  run: RunnerHealthResultSchema.omit({ executionId: true, commandId: true, login: true }).strip(),
  login: RunnerHealthResultSchema.shape.login.unwrap().strip().optional(),
});

const helperWorker = z.object({
  executionId: z.string(),
  commandId: z.string(),
  run: RunnerHelperResultSchema.omit({
    executionId: true,
    commandId: true,
    text: true,
    replies: true,
    startWork: true,
    probe: true,
    look: true,
  }).strip(),
  text: RunnerHelperResultSchema.shape.text,
  replies: RunnerHelperResultSchema.shape.replies,
  startWork: RunnerHelperResultSchema.shape.startWork,
  probe: RunnerHelperResultSchema.shape.probe,
  look: RunnerHelperResultSchema.shape.look,
});

export async function openRunnerHealthRuntime(options: {
  root: string;
  daemon: Pick<
    RunnerDaemon,
    | "status"
    | "pendingCommands"
    | "pollCommands"
    | "acknowledgeCommand"
    | "postHealth"
    | "heartbeat"
  > &
    Partial<
      Pick<
        RunnerDaemon,
        | "pollHelperCommands"
        | "helperLease"
        | "gitRelay"
        | "postHelperResult"
        | "carriesCredential"
        | "restoreCredentials"
        | "prepareCredentials"
        | "releaseCredentials"
      >
    >;
  spool: RunnerSpool;
  results: RunnerResults;
  conversations?: () => number;
  broker?: RunnerBrokerClient;
  now?: () => number;
  monotonic?: () => number;
  onError?: (error: Error) => void;
  onHealth?: (failure: string | null) => void;
  networkGit?: typeof runGitHubGit;
}) {
  if (!isAbsolute(options.root) || options.daemon.status().phase !== "paired")
    throw new Error("Paired runner and absolute health root are required");
  const info = statSync(options.root);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700)
    throw new Error("Runner health root must be private");
  const path = join(options.root, "health.db");
  const db = openDatabase(path);
  chmodSync(path, 0o600);
  createHealthStore(db);
  const q = drizzle(db);
  const setPhase = (id: string, phase: "running" | "interrupted" | "complete") =>
    q.update(healthExecution).set({ phase }).where(eq(healthExecution.id, id)).run();
  const markPublishing = (id: string, result: string) =>
    q
      .update(healthExecution)
      .set({ phase: "publishing", result })
      .where(eq(healthExecution.id, id))
      .run();
  const broker =
    options.broker ??
    createWorkerSupervisor({
      stateRoot: join(options.root, "workers"),
      spool: options.spool,
      results: options.results,
      restoreCredentials: (id) => options.daemon.restoreCredentials?.(id),
      prepareCredentials: async (id) => options.daemon.prepareCredentials?.(id),
    });
  const now = options.now ?? Date.now;
  const monotonic = options.monotonic ?? (() => performance.now());
  function publishFailure(entry: Entry, reason: string) {
    const { command } = entry;
    entry.result = RunnerHelperResultSchema.parse({
      ...{ executionId: entry.id, commandId: command.id, role: "implementer", text: "" },
      ...{ stopReason: "error", errorMessage: reason.slice(0, 4_096) },
      ...{ cancelled: false, timedOut: false, authRequired: false, agentExited: true },
      ...("account" in command && command.account ? { account: command.account } : {}),
    });
    markPublishing(entry.id, JSON.stringify(entry.result));
  }
  let active: Entry | undefined;
  const talks = new Map<string, Entry>();
  try {
    for (const row of q
      .select({
        id: healthExecution.id,
        payload: healthExecution.payload,
        phase: healthExecution.phase,
        result: healthExecution.result,
      })
      .from(healthExecution)
      .where(notInArray(healthExecution.phase, ["complete", "interrupted"]))
      .orderBy(sql`rowid`)
      .all()) {
      await broker.stop(row.id);
      const parsed = RunnerCommandSchema.safeParse(JSON.parse(row.payload));
      if (!parsed.success) {
        setPhase(row.id, "interrupted");
        continue;
      }
      const command = parsed.data;
      if (
        row.phase === "publishing" &&
        command.type === "helper" &&
        row.result &&
        command.expiresAt > now()
      ) {
        if (active && !conversation(command))
          throw new Error("Multiple runner helper receipts are unfinished");
        const result = RunnerHelperResultSchema.parse(JSON.parse(row.result));
        if (result.executionId !== row.id || result.commandId !== command.id)
          throw new Error("Runner helper receipt identity mismatch");
        const entry = {
          id: row.id,
          command,
          result,
          deadline: monotonic() + command.expiresAt - now(),
        };
        if (conversation(command)) talks.set(row.id, entry);
        else active = entry;
      } else if (
        command.type === "helper" &&
        looks(command) &&
        !active &&
        command.expiresAt > now()
      ) {
        const deadline = monotonic() + command.expiresAt - now();
        const entry: Entry = { id: row.id, command, deadline };
        publishFailure(entry, RESTARTED);
        active = entry;
      } else setPhase(row.id, "interrupted");
    }
    await broker.sweep?.();
  } catch (error) {
    db.close();
    throw error;
  }
  let closed = false;
  let ticking: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  const report = (error?: unknown) =>
    options.onError?.(error instanceof Error ? error : new Error("Runner health operation failed"));
  async function prepareCredentials({ command }: Entry) {
    if (!runnerCommandAccount(command)) return;
    try {
      await options.daemon.prepareCredentials?.(command.id);
    } catch (error) {
      // Why: The worker starts without a sign-in then, and reports that to Paws.
      if (!(error instanceof Error) || error.message !== SIGN_IN_REFUSED) throw error;
      journalCaught(error, "runner-health-runtime.prepareCredentials", null);
    }
  }
  const writeFailures = new Map<string, { result: RunnerHealthResult; expiresAt: number }>();
  function reportWriteFailure(entry: Entry, error: unknown) {
    let cause = error;
    for (let depth = 0; cause && depth < 5; depth++, cause = (cause as Error).cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const matched = WRITE_ERROR.exec(String((cause as NodeJS.ErrnoException).code))?.[1];
      if (!matched) continue;
      if (entry.command.type === "helper" || entry.result) return;
      const result = RunnerHealthResultSchema.parse({
        executionId: entry.id,
        commandId: entry.command.id,
        role: "implementer",
        stopReason: "error",
        errorMessage: (message.includes(matched) ? message : `${matched}: ${message}`).slice(
          0,
          16_384,
        ),
        cancelled: false,
        timedOut: false,
        authRequired: false,
        agentExited: false,
        ...(entry.command.account ? { account: entry.command.account } : {}),
      });
      writeFailures.set(entry.id, { result, expiresAt: entry.command.expiresAt });
      return postWriteFailures();
    }
  }
  let posting: Promise<void> | undefined;
  function postWriteFailures() {
    posting ??= (async () => {
      for (const [id, failure] of writeFailures) {
        if (now() >= failure.expiresAt) writeFailures.delete(id);
        else
          await options.daemon.postHealth(failure.result).then(
            () => writeFailures.delete(id),
            (error) => {
              journalCaught(error, "runner-health-runtime.postWriteFailures", null);
              if (error instanceof RunnerRequestError && [403, 409, 410].includes(error.status))
                writeFailures.delete(id);
            },
          );
      }
    })().finally(() => {
      posting = undefined;
    });
  }
  /* Invariant: An execution waits for this job, so the runner says that it failed. False when Paws doesn't want to hear it any more. */
  async function reportLookFailure(entry: Entry, error: unknown): Promise<boolean> {
    const refused = error instanceof RunnerRequestError && REFUSED.includes(error.status);
    if (!looks(entry.command) || entry.result || entry.interrupted || refused || closed)
      return false;
    if (entry.command.expiresAt <= now() || options.daemon.status().phase !== "paired")
      return false;
    await broker.stop(entry.id);
    options.daemon.releaseCredentials?.(entry.command.id);
    if (entry.interrupted || closed) return false;
    const silent = (error as NodeJS.ErrnoException).code === "ENOENT";
    publishFailure(entry, silent ? "The agent stopped without a result." : errorSummary(error));
    return true;
  }
  async function openRelay({ command }: Entry, repository: string) {
    if (!options.daemon.gitRelay) throw new Error("Runner helper repositories are unavailable");
    return options.daemon.gitRelay.open({ kind: "helper", commandId: command.id, repository });
  }
  async function snapshot(entry: Entry, repository: string) {
    const relay = await openRelay(entry, repository);
    const signal = AbortSignal.timeout(HELPER_REPOSITORY_MS);
    const [owner, repo] = repository.split("/") as [string, string];
    const workspace = join(options.root, "repositories", entry.id, owner, repo);
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: options.root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    };
    try {
      const prepared = await prepareRepositorySnapshot({
        owner,
        repo,
        remoteUrl: relay.url,
        workspace,
        maxArchiveBytes: 536_870_912,
        signal,
        env,
        async networkGit(args) {
          await (options.networkGit ?? runGitHubGit)({
            operation: "clone",
            remoteUrl: relay.url,
            token: null,
            cwd: options.root,
            dest: args.at(-1)!,
            env,
            signal,
          });
          return "";
        },
      });
      return {
        clean: () => removeSnapshot(workspace),
        publish: () =>
          publishRunnerHelperRepository(options.spool, entry.id, {
            repository,
            commit: prepared.commit,
            snapshot: prepared.path,
          }),
        commit: prepared.commit,
      };
    } catch (error) {
      await removeSnapshot(workspace);
      throw error;
    } finally {
      await relay.close();
    }
  }
  async function mainBundle(entry: Entry) {
    const { command } = entry;
    const wanted = command.type === "helper" ? (command.probe ?? command.look) : undefined;
    const repository = wanted?.repository;
    if (!repository) throw new Error("Runner helper takes no repository.");
    const signal = AbortSignal.timeout(HELPER_REPOSITORY_MS);
    const directory = join(options.root, "repositories", entry.id);
    const mirror = join(directory, "probe.git");
    const bundle = join(directory, "probe.bundle");
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: options.root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    };
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    await git(["init", "-q", "--bare", mirror], { env, signal });
    const relay = await openRelay(entry, repository);
    try {
      await (options.networkGit ?? runGitHubGit)({
        operation: "fetch",
        remoteUrl: relay.url,
        token: null,
        cwd: options.root,
        dest: mirror,
        refspec: "+refs/heads/main:refs/heads/main",
        env,
        signal,
      });
    } finally {
      await relay.close();
    }
    if ("commit" in wanted)
      await git(
        ["--git-dir", mirror, "merge-base", "--is-ancestor", wanted.commit, "refs/heads/main"],
        { env, signal },
      ).catch(() => {
        throw new Error(`The commit ${wanted.commit.slice(0, 7)} isn't on main any more.`);
      });
    await git(["--git-dir", mirror, "bundle", "create", "-q", bundle, "refs/heads/main"], {
      env,
      signal,
    });
    chmodSync(bundle, 0o600);
    return bundle;
  }
  async function removeSnapshot(workspace: string) {
    await Promise.all(
      [workspace, `${workspace}.repository.json`].map((target) =>
        rm(target, { recursive: true, force: true }),
      ),
    );
  }
  async function addRepository(entry: Entry, repository: string) {
    const listed = runnerHelperRepositories(options.spool, entry.id).find(
      (added) => added.repository === repository,
    );
    if (listed) return { path: listed.path, commit: listed.commit };
    const repositories = entry.repositories!;
    if (
      !repositories.requested.has(repository) &&
      repositories.requested.size >= RUNNER_HELPER_REPOSITORIES
    )
      throw new Error("Runner helper repository limit reached");
    repositories.requested.add(repository);
    const prepared = await snapshot(entry, repository);
    try {
      return { path: prepared.publish(), commit: prepared.commit };
    } finally {
      await prepared.clean();
    }
  }
  async function answerRepositories(entry: Entry) {
    const repositories = entry.repositories;
    if (!repositories) return;
    let raw: Buffer;
    try {
      raw = readRunnerResultFile(options.results, entry.id, "events.jsonl");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return;
    }
    const read = readRunnerToolRequests(raw, repositories.offset);
    repositories.offset = read.offset;
    for (const request of read.repositories) {
      if (
        repositories.answered.has(request.requestId) ||
        closed ||
        entry.interrupted ||
        entry.result
      )
        continue;
      repositories.answered.add(request.requestId);
      let answer: { path: string; commit: string } | { error: string };
      try {
        answer = await addRepository(entry, request.repository);
      } catch (error) {
        journalCaught(error, "runner-health-runtime.answerRepositories.add", null);
        answer = { error: `Paws could not add ${request.repository}.` };
      }
      publishRunnerAnswer(options.spool, entry.id, {
        requestId: request.requestId,
        answer: JSON.stringify(answer),
      });
    }
  }
  function adding(entry: Entry) {
    const repositories = entry.repositories;
    if (!repositories || repositories.adding) return;
    if (closed || entry.interrupted || entry.result) {
      clearInterval(repositories.timer);
      return;
    }
    repositories.adding = answerRepositories(entry)
      .catch(journalRejection("runner-health-runtime.adding", report, null))
      .finally(() => {
        repositories.adding = undefined;
      });
  }
  async function interrupt(entry: Entry) {
    clearInterval(entry.repositories?.timer);
    entry.interrupted = true;
    entry.stopped ??= (async () => {
      await broker.stop(entry.id);
      options.daemon.releaseCredentials?.(entry.command.id);
      // Why: The next start of the runner finds it and tells Paws.
      if (!(closed && looks(entry.command))) setPhase(entry.id, "interrupted");
    })().catch((error) => {
      entry.stopped = undefined;
      throw error;
    });
    await entry.stopped;
  }
  function check(entry: Entry) {
    if (
      closed ||
      entry.interrupted ||
      (entry.unreachable && outlives(entry.command)
        ? now() >= (entry.renewedUntil ?? entry.command.expiresAt) + 300_000
        : now() >= (entry.renewedUntil ?? entry.command.expiresAt) ||
          monotonic() >= entry.deadline) ||
      options.daemon.status().phase !== "paired"
    )
      throw new Error("Runner health command has expired");
  }
  function pulse(entry: Entry | undefined = active) {
    if (entry?.pulsing) return entry.pulsing;
    if (closed || !entry) return Promise.resolve();
    const started = monotonic();
    entry.pulsing = (async () => {
      if (entry.command.type === "helper") {
        if (!options.daemon.helperLease) throw new Error("Runner helper lease is unavailable");
        const lease = await options.daemon.helperLease(entry.command.id);
        entry.renewedUntil = lease.expiresAt;
      } else await options.daemon.heartbeat();
      entry.unreachable = false;
      entry.deadline = Math.min(
        started + 60_000,
        monotonic() + Math.max(0, (entry.renewedUntil ?? entry.command.expiresAt) - now()),
      );
    })().finally(() => {
      entry.pulsing = undefined;
    });
    return entry.pulsing;
  }
  async function advance(entry: Entry): Promise<"released" | "finished" | "held"> {
    if (entry.interrupted) {
      await interrupt(entry);
      return "released";
    }
    try {
      check(entry);
      if (entry.command.type === "helper") {
        try {
          await pulse(entry);
        } catch (error) {
          if (error instanceof RunnerRequestError && REFUSED.includes(error.status)) throw error;
          entry.unreachable = true;
          check(entry);
          if (entry.result || broker.alive?.(entry.id) !== false) return "held";
        }
      }
      check(entry);
      if (!entry.result) {
        let raw: Buffer;
        try {
          raw = readRunnerResultFile(options.results, entry.id, "result.json");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          journalCaught(
            error,
            "runner-health-runtime.step.readRunnerResultFile",
            null,
            "optional file may be absent",
          );
          if (broker.alive?.(entry.id) !== false) return "held";
          raw = readRunnerResultFile(options.results, entry.id, "result.json");
        }
        try {
          JSON.parse(raw.toString("utf8"));
        } catch (caughtError3) {
          journalCaught(caughtError3, "runner-health-runtime.step.parse", null);
          return "held";
        }
        await broker.stop(entry.id);
        options.daemon.releaseCredentials?.(entry.command.id);
        broker.discard?.(entry.id);
        check(entry);
        const payload = JSON.parse(
          readRunnerResultFile(options.results, entry.id, "result.json").toString("utf8"),
        );
        if (entry.command.type === "helper") {
          const result = helperWorker.parse(payload);
          if (result.executionId !== entry.id || result.commandId !== entry.command.id)
            throw new Error("Runner helper result identity mismatch");
          entry.result = RunnerHelperResultSchema.parse({
            ...result.run,
            executionId: entry.id,
            commandId: entry.command.id,
            ...(entry.command.account ? { account: entry.command.account } : {}),
            text: result.text,
            ...(result.replies ? { replies: result.replies } : {}),
            ...(result.startWork ? { startWork: result.startWork } : {}),
            ...(result.probe && entry.command.purpose === "probe_write"
              ? { probe: result.probe }
              : {}),
            ...(result.look && looks(entry.command) ? { look: result.look } : {}),
          });
          markPublishing(entry.id, JSON.stringify(entry.result));
        } else {
          const result = worker.parse(payload);
          if (
            result.executionId !== entry.id ||
            result.commandId !== entry.command.id ||
            result.run.role !== "implementer"
          )
            throw new Error("Runner health result identity mismatch");
          if (
            (entry.command.type === "probe" && result.login) ||
            (entry.command.type === "login_check" && result.login?.agent !== entry.command.agent)
          )
            throw new Error("Runner health result does not match the command");
          entry.result = RunnerHealthResultSchema.parse({
            ...result.run,
            executionId: entry.id,
            commandId: entry.command.id,
            ...(entry.command.account ? { account: entry.command.account } : {}),
            ...(result.login ? { login: result.login } : {}),
          });
        }
        await broker.resetUnit?.(entry.id);
      }
      try {
        if (entry.command.type === "helper") {
          await pulse(entry);
          check(entry);
          if (!options.daemon.postHelperResult)
            throw new Error("Runner helper result transport is unavailable");
          await options.daemon.postHelperResult(RunnerHelperResultSchema.parse(entry.result));
        } else await options.daemon.postHealth(RunnerHealthResultSchema.parse(entry.result));
      } catch (error) {
        if (error instanceof RunnerRequestError && [403, 409].includes(error.status)) throw error;
        journalCaught(error, "runner-health-runtime.step.pulse", null);
        report();
        return "held";
      }
      check(entry);
      setPhase(entry.id, "complete");
      return "finished";
    } catch (caughtError4) {
      journalCaught(caughtError4, "runner-health-runtime.step.check", null);
      reportWriteFailure(entry, caughtError4);
      if (!(await reportLookFailure(entry, caughtError4))) await interrupt(entry);
      report();
    }
    return "held";
  }
  async function step() {
    postWriteFailures();
    for (const entry of [...talks.values()])
      if ((await advance(entry)) !== "held") talks.delete(entry.id);
    let slot = true;
    if (active) {
      const outcome = await advance(active);
      if (outcome !== "held") active = undefined;
      slot = outcome === "released";
    }
    const room = talks.size < (options.conversations?.() ?? 0);
    if (closed || (!slot && !room)) return;
    await options.daemon.pollHelperCommands?.();
    if (slot) await options.daemon.pollCommands();
    if (closed) return;
    for (const input of options.daemon.pendingCommands()) {
      if (input.type !== "probe" && input.type !== "login_check" && input.type !== "helper")
        continue;
      const talk = conversation(input);
      if (talk ? !room : !slot) continue;
      if (
        input.type === "helper" &&
        (!options.daemon.helperLease || !options.daemon.postHelperResult)
      )
        continue;
      const command = RunnerCommandSchema.parse(input) as Command;
      const previous = q
        .select({ payload: healthExecution.payload })
        .from(healthExecution)
        .where(eq(healthExecution.commandId, command.id))
        .get();
      if (previous) {
        if (previous.payload !== JSON.stringify(command))
          throw new Error("Runner health command changed");
        await options.daemon.acknowledgeCommand(command.id);
        continue;
      }
      if (command.expiresAt <= now()) {
        await options.daemon.acknowledgeCommand(command.id);
        continue;
      }
      const id = ulid(now());
      q.insert(healthExecution)
        .values({ id, commandId: command.id, payload: JSON.stringify(command), phase: "preparing" })
        .run();
      const entry: Entry = {
        id,
        command,
        deadline: monotonic() + Math.min(60_000, command.expiresAt - now()),
      };
      if (talk) talks.set(id, entry);
      else active = entry;
      try {
        check(entry);
        if (command.type === "helper") await pulse(entry);
        check(entry);
        const prepared: Awaited<ReturnType<typeof snapshot>>[] = [];
        if (command.type === "helper" && command.repositories) {
          entry.repositories = { offset: 0, requested: new Set(), answered: new Set() };
          for (const repository of command.repositories) {
            entry.repositories.requested.add(repository);
            try {
              prepared.push(await snapshot(entry, repository));
            } catch (error) {
              journalCaught(error, "runner-health-runtime.step.snapshot", null);
            }
            await pulse(entry);
            check(entry);
          }
        }
        const bundle =
          command.type === "helper" && (command.probe ?? command.look)
            ? await mainBundle(entry)
            : undefined;
        if (bundle) {
          await pulse(entry);
          check(entry);
        }
        await prepareCredentials(entry);
        check(entry);
        publishRunnerJob(
          options.spool,
          {
            executionId: id,
            command,
            ...(options.daemon.carriesCredential?.(command.id) ? { managedSignIn: true } : {}),
          },
          bundle ? { repositoryBundle: bundle } : {},
        );
        if (bundle)
          await rm(join(options.root, "repositories", id), { recursive: true, force: true });
        for (const repository of prepared) {
          try {
            repository.publish();
          } catch (error) {
            journalCaught(error, "runner-health-runtime.step.publishRepository", null);
          }
          await repository.clean();
        }
        check(entry);
        const receipt = await broker.start(id);
        if (receipt.alreadyAdmitted)
          throw new Error("Runner execution identity was already consumed");
        check(entry);
        if (command.type === "helper") await pulse(entry);
        check(entry);
        setPhase(id, "running");
        entry.running = true;
        options.onHealth?.(null);
        if (entry.repositories && options.daemon.gitRelay)
          entry.repositories.timer = setInterval(() => adding(entry), 250);
        await options.daemon
          .acknowledgeCommand(command.id)
          .catch(journalRejection("runner-health-runtime.step.acknowledgeCommand", report, null));
      } catch (caughtError5) {
        journalCaught(caughtError5, "runner-health-runtime.step.check", null);
        options.onHealth?.(
          (caughtError5 instanceof Error && caughtError5.message.trim()) ||
            "Runner health operation failed",
        );
        await rm(join(options.root, "repositories", id), { recursive: true, force: true });
        reportWriteFailure(entry, caughtError5);
        if (!(await reportLookFailure(entry, caughtError5))) await interrupt(entry);
        report();
      }
      return;
    }
  }
  const entries = () => [...(active ? [active] : []), ...talks.values()];
  const heartbeat = setInterval(() => {
    for (const entry of entries()) {
      if (entry.running && !entry.interrupted && !entry.result)
        void prepareCredentials(entry).catch(
          journalRejection("runner-health-runtime.openRunnerHealthRuntime.signIn", report, null),
        );
      void pulse(entry)
        .catch(async (caughtError6) => {
          journalCaught(caughtError6, "runner-health-runtime.openRunnerHealthRuntime.pulse", null);
          if (
            outlives(entry.command) &&
            !(caughtError6 instanceof RunnerRequestError && REFUSED.includes(caughtError6.status))
          ) {
            entry.unreachable = true;
            return;
          }
          if (
            (active === entry || talks.get(entry.id) === entry) &&
            entry.command.type === "helper"
          )
            await interrupt(entry);
          report();
        })
        .catch(
          journalRejection("runner-health-runtime.openRunnerHealthRuntime.catch", report, null),
        );
    }
  }, 15_000);
  const watchdog = setInterval(() => {
    for (const entry of entries()) {
      if (entry.interrupted) continue;
      try {
        check(entry);
      } catch (caughtError7) {
        journalCaught(caughtError7, "runner-health-runtime.openRunnerHealthRuntime.check", null);
        void interrupt(entry).catch(
          journalRejection("runner-health-runtime.openRunnerHealthRuntime.interrupt", report, null),
        );
      }
    }
  }, 250);
  return {
    workerLogs: {
      root: join(options.root, "workers"),
      finished(id: string) {
        const row = q
          .select({ phase: healthExecution.phase })
          .from(healthExecution)
          .where(eq(healthExecution.id, id))
          .get();
        if (!row) return undefined;
        return ["complete", "interrupted"].includes(row.phase) && !broker.alive?.(id);
      },
    },
    holds: () =>
      [...(active ? [active] : []), ...talks.values()].flatMap(({ id, command }) => [
        id,
        ...(command.type === "helper" && command.conversation ? [command.conversation.runId] : []),
      ]),
    status: () => ({
      active: active ? { executionId: active.id, commandId: active.command.id } : null,
      conversations: [...talks.values()].map((entry) => ({
        executionId: entry.id,
        commandId: entry.command.id,
      })),
    }),
    tick() {
      if (closed) return Promise.reject(new Error("Runner health runtime is closed"));
      ticking ??= step().finally(() => {
        ticking = undefined;
      });
      return ticking;
    },
    stop() {
      stopping ??= (async () => {
        closed = true;
        clearInterval(watchdog);
        clearInterval(heartbeat);
        const held = entries();
        await Promise.all(held.map((entry) => interrupt(entry)));
        await Promise.allSettled([
          ticking,
          ...held.flatMap((entry) => [entry.pulsing, entry.repositories?.adding]),
        ]);
        db.close();
      })();
      return stopping;
    },
  };
}
