import { journal, journalCaught } from "../journal";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { chmodSync, writeSync } from "node:fs";
import { z } from "zod";
import { openDatabase, sqliteDb } from "../runner-journal";
import type { Changes } from "bun:sqlite";
import { and, desc, eq, inArray, lt, notInArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { runnerAgentRules } from "../plugins";
import { readPackageStatus, writePackageRequests } from "./packages";
import { commandCredentials } from "./provider-credentials";
import { createCommandStore } from "./commands-ddl";
import { createCodeHostRelay } from "./code-host-relay";
import { createGitRelay, type GitRelay, type PawsConnection } from "./git-relay";
import {
  ISSUE_VM_DISKS_QUERY,
  IssueVmHostViewSchema,
  type IssueVmHostView,
  type IssueVmSleepRefusal,
} from "./issue-vm-machines";
import { commandReceipt, pendingCommand, pendingRetroCommand } from "./commands-schema";
import {
  externalProvider,
  RUNNER_ACCOUNT_PROTOCOL,
  RUNNER_MEMORY_ACCOUNT_PROTOCOL,
  RunnerAccountCapabilitySchema,
  RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS,
  runnerCommandAccount,
  type RunnerAgentCredentialStore,
  type RunnerAccountCapability,
  RunnerCommandSchema,
  RunnerRepositoryIdSchema,
  RunnerArtifactChunkSchema,
  RunBundleChunkSchema,
  RunBundleFinishSchema,
  RunBundleReceiptSchema,
  type RunBundleChunk,
  type RunBundleFinish,
  RunPublicationSchema,
  RunnerHealthResultSchema,
  RunnerHelperResultSchema,
  RunnerHostMetricsSchema,
  RunnerStorageCleanupResultSchema,
  RunnerStorageReportSchema,
  RunnerRepositoryCommandResultSchema,
  RunnerCommandEnvelopeSchema,
  checkRunnerCommand,
  RunnerAccessTokenSchema,
  isLeasedRunnerCommand,
  type RunnerCommand,
  type RunnerArtifactChunk,
  type RunnerCommandRejection,
  type RunnerHealthResult,
  type RunnerHelperResult,
  type RunnerHostMetrics,
  type RunnerStorageCleanupResult,
  type RunnerStorageReport,
  type RunnerHostStatus,
  type RunnerFilesystem,
  type RunnerRepositoryCommand,
  type RunnerRepositoryCommandResult,
  type RunnerInstalledAgent,
  type RunnerInstalledRuntime,
  type RunnerInstalledSkill,
  type RunnerResult,
  type RunnerSkill,
  RUNNER_SKILL_BUNDLE_LIMIT,
  RunnerInstalledAgentsSchema,
  RunnerInstalledRuntimesSchema,
  RunnerInstalledSkillsSchema,
  RunnerSkillSchema,
  runnerReleaseAtLeast,
  type RunnerVersion,
} from "../runner-protocol";
import {
  RunnerTranscriptChunkSchema,
  RunnerTranscriptFinishSchema,
  RUNNER_TRANSCRIPT_MAX_BYTES,
  type RunnerTranscriptChunk,
  type RunnerTranscriptFinish,
} from "../runner-transcripts";
import {
  AgentSessionChunkSchema,
  AgentSessionFinishSchema,
  AgentSessionReadSchema,
  AGENT_SESSION_MAX_BYTES,
  type AgentSessionChunk,
  type AgentSessionFinish,
  type AgentSessionRead,
} from "../agent-sessions";
import { forgetState, identifier, readState, writeState, type RunnerState } from "./state";
import { downloadRunnerInputs } from "./inputs";
import { pendingPackageUpgrade } from "./host";
import {
  httpsOrigin,
  isIdentityRejected,
  requestBytes,
  requestJson,
  requestStream,
  RunnerRequestError,
} from "./transport";
import {
  RunnerAnswersRequestSchema,
  RunnerAnswersSchema,
  RunnerEventDeliverySchema,
  RunnerEventReceiptSchema,
  RunnerFollowUpsSchema,
  RunnerGrantRequestSchema,
  RunnerGrantSchema,
  RunnerGrantTokenSchema,
  RunnerHeartbeatSchema,
  RunnerResultDeliverySchema,
  type RunnerEventDelivery,
  type RunnerGrantRequest,
} from "./work";

const runnerName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((value) =>
    Array.from(value).every(
      (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
    ),
  );
export const EnrollmentTokenSchema = z
  .string()
  .min(16)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/);

const JoinedSchema = z.strictObject({
  status: z.literal("approved"),
  runnerId: identifier,
  workspaceId: identifier,
  runnerToken: RunnerAccessTokenSchema,
});

const RETIRED_RECEIPT_RETENTION_MS = 24 * 60 * 60_000;
const RETIRED_PRUNE_INTERVAL_MS = 10 * 60_000;
const IDENTITY_REJECTED_RETRY_MS = 60_000;
const HEARTBEAT_SHAPE_RETRY_MS = 10 * 60_000;

function heartbeatFields(attempt: unknown): Set<string> {
  const entries = Object.entries(attempt as Record<string, unknown>);
  const fields = new Set(entries.filter(([, value]) => value !== undefined).map(([key]) => key));
  const skills = (attempt as { skills?: { waiting?: unknown }[] }).skills;
  if (skills?.some((skill) => skill.waiting !== undefined)) fields.add("skills.waiting");
  return fields;
}

export type RunnerDaemonOptions = {
  root: string;
  controlPlaneUrl: string;
  serverCa?: string;
  allowedRepositories?: readonly string[];
  concurrency?: number;
  conversationConcurrency?: number;
  packageManifest?: string;
  manageSystemPackages?: boolean;
  now?: () => number;
  sampleHost?: () => RunnerHostStatus;
  sampleFilesystems?: () => RunnerFilesystem[];
  accountBindings?: () => RunnerAccountCapability["bindings"];
  programReady?: (agent: string) => boolean;
  agentCredentials?: RunnerAgentCredentialStore;
  memorySignIns?: () => boolean;
  log?: (line: string) => void;
};

export function openRunnerDaemon(options: RunnerDaemonOptions) {
  const ceiling = z
    .number()
    .int()
    .min(1)
    .max(16)
    .parse(options.concurrency ?? 1);
  let applied = ceiling;
  const conversations =
    options.conversationConcurrency === undefined
      ? undefined
      : z.number().int().min(0).max(16).parse(options.conversationConcurrency);
  const controlPlaneUrl = httpsOrigin(options.controlPlaneUrl);
  const now = options.now ?? Date.now;
  let state = readState(options.root);
  let closed = false;
  let observedAt = 0;
  let belowMinimum = false;
  let rejection: { error: RunnerRequestError; attemptAt: number } | null = null;
  let refusedFields: string[][] = [];
  let refusedAt = 0;
  if (state && state.controlPlaneUrl !== controlPlaneUrl)
    throw new Error("Runner endpoint origin does not match the paired state.");
  const dbPath = join(options.root, "commands.db");
  const db = openDatabase(dbPath);
  chmodSync(dbPath, 0o600);
  createCommandStore(db);
  const store = sqliteDb(db);
  const q = drizzle(db);
  // Why: A command this runner cannot read can never start.
  const unreadable = q
    .select({ id: pendingCommand.id, payload: pendingCommand.payload })
    .from(pendingCommand)
    .all()
    .filter(({ payload }) => !RunnerCommandSchema.safeParse(JSON.parse(payload)).success);
  if (unreadable.length)
    q.delete(pendingCommand)
      .where(
        inArray(
          pendingCommand.id,
          unreadable.map(({ id }) => id),
        ),
      )
      .run();
  const changes = (query: { run(): unknown }) => (query.run() as Changes).changes;
  const storedCommand = (id: string) =>
    q
      .select({ payload: pendingCommand.payload })
      .from(pendingCommand)
      .where(eq(pendingCommand.id, id))
      .get();
  const claimCommand = (id: string, expiresAt: number) =>
    changes(q.insert(commandReceipt).values({ id, expiresAt }).onConflictDoNothing()) === 1;

  let prunedAt = Number.NEGATIVE_INFINITY;
  async function pruneRetired(): Promise<number> {
    ensureOpen();
    const at = now();
    if (at - prunedAt < RETIRED_PRUNE_INTERVAL_MS && at >= prunedAt) return 0;
    prunedAt = at;
    const cutoff = at - RETIRED_RECEIPT_RETENTION_MS;
    return store.transaction(function* (tx) {
      const expired = q
        .select({ id: commandReceipt.id })
        .from(commandReceipt)
        .where(lt(commandReceipt.expiresAt, cutoff));
      const commands = yield* tx.all(
        q
          .delete(pendingCommand)
          .where(and(eq(pendingCommand.acknowledged, 2), inArray(pendingCommand.id, expired)))
          .returning({ id: pendingCommand.id }),
      );
      yield* tx.exec(q.delete(pendingRetroCommand).where(inArray(pendingRetroCommand.id, expired)));
      const receipts = yield* tx.all(
        q
          .delete(commandReceipt)
          .where(
            and(
              lt(commandReceipt.expiresAt, cutoff),
              notInArray(
                commandReceipt.id,
                q.select({ id: pendingCommand.id }).from(pendingCommand),
              ),
            ),
          )
          .returning({ id: commandReceipt.id }),
      );
      return commands.length + receipts.length;
    });
  }
  function ensureOpen() {
    if (closed) throw new Error("Runner daemon is closed.");
  }
  function paired(): RunnerState {
    ensureOpen();
    if (!state) throw new Error("Runner is not paired.");
    return state;
  }
  function unchangedIdentity(identity: RunnerState) {
    if (paired() !== identity)
      throw new Error("Runner identity changed while awaiting the response.");
  }
  const connection = (identity: RunnerState) => ({
    origin: controlPlaneUrl,
    token: identity.token,
    ...(options.serverCa ? { serverCa: options.serverCa } : {}),
  });
  function status() {
    ensureOpen();
    if (!state) return { phase: "unpaired" as const };
    return {
      phase: "paired" as const,
      runnerId: state.runnerId,
      workspaceId: state.workspaceId,
    };
  }
  function identityRetryIn(): number {
    if (!rejection) return 0;
    const elapsed = now() - rejection.attemptAt;
    return elapsed >= 0 && elapsed < IDENTITY_REJECTED_RETRY_MS
      ? IDENTITY_REJECTED_RETRY_MS - elapsed
      : 0;
  }
  async function authenticated(
    path: string,
    method: "GET" | "POST",
    body?: unknown,
    runGrant?: string,
    timeoutMs?: number,
  ) {
    if (rejection) {
      if (identityRetryIn() > 0) throw rejection.error;
      rejection.attemptAt = now();
    }
    try {
      const response = await send(path, method, body, runGrant, timeoutMs);
      rejection = null;
      return response;
    } catch (error) {
      if (isIdentityRejected(error)) {
        if (!rejection)
          (options.log ?? console.error)(
            `This runner's identity is no longer known to ${controlPlaneUrl}. Add it again from Runners and run the command there.`,
          );
        rejection = { error, attemptAt: rejection?.attemptAt ?? now() };
      } else if (error instanceof RunnerRequestError && error.status < 500) rejection = null;
      throw error;
    }
  }
  async function send(
    path: string,
    method: "GET" | "POST",
    body?: unknown,
    runGrant?: string,
    timeoutMs?: number,
  ) {
    const identity = paired();
    const response = await requestJson(
      { ...connection(identity), path, method, body, runGrant },
      timeoutMs,
    );
    unchangedIdentity(identity);
    return response;
  }
  function pendingCommands(): RunnerCommand[] {
    paired();
    return q
      .select({ payload: pendingCommand.payload })
      .from(pendingCommand)
      .where(eq(pendingCommand.acknowledged, 0))
      .orderBy(sql`rowid`)
      .all()
      .map((row) => RunnerCommandSchema.parse(JSON.parse(row.payload)));
  }
  async function acknowledgeCommand(id: string): Promise<void> {
    const identity = paired();
    identifier.parse(id);
    const row = storedCommand(id);
    if (!row) throw new Error("Runner command is unknown.");
    const command = RunnerCommandSchema.parse(JSON.parse(row.payload));
    const queue = command.type === "helper" ? "helper-commands" : "commands";
    q.update(pendingCommand)
      .set({ acknowledged: 1 })
      .where(and(eq(pendingCommand.id, id), eq(pendingCommand.acknowledged, 0)))
      .run();
    try {
      const receipt = await authenticated(`/v1/${queue}/${encodeURIComponent(id)}/ack`, "POST", {});
      if (command.type === "helper") z.strictObject({ ok: z.literal(true) }).parse(receipt);
    } catch (error) {
      if (
        command.type !== "helper" ||
        !(error instanceof RunnerRequestError) ||
        error.status !== 409
      )
        throw error;
      journalCaught(error, "daemon.acknowledgeCommand.authenticated", null);
    }
    unchangedIdentity(identity);
    q.update(pendingCommand).set({ acknowledged: 2 }).where(eq(pendingCommand.id, id)).run();
  }
  function helperCommand(id: string, renewing = false) {
    paired();
    identifier.parse(id);
    const row = storedCommand(id);
    const command = row ? RunnerCommandSchema.parse(JSON.parse(row.payload)) : null;
    if (command?.type !== "helper" || (!renewing && command.expiresAt <= now()))
      throw new Error("Runner helper command is unavailable or expired.");
    return command;
  }
  function repositoryCommand(id: string): RunnerRepositoryCommand {
    paired();
    identifier.parse(id);
    const row = storedCommand(id);
    const command = row ? RunnerCommandSchema.parse(JSON.parse(row.payload)) : null;
    if (command?.type !== "rebase" || command.expiresAt <= now())
      throw new Error("Runner repository command is unavailable or expired.");
    return command;
  }
  function workCommand(runId: string, generation: number) {
    paired();
    identifier.parse(runId);
    const field = (path: string) => sql`json_extract(${pendingCommand.payload},${path})`;
    const stored = q
      .select({ payload: pendingCommand.payload })
      .from(pendingCommand)
      .where(
        and(
          eq(field("$.runId"), runId),
          eq(field("$.generation"), generation),
          inArray(field("$.type"), ["run", "review", "checks"]),
        ),
      )
      .orderBy(desc(sql`rowid`))
      .limit(1)
      .get();
    if (!stored) throw new Error("Runner work command is unknown.");
    const command = RunnerCommandSchema.parse(JSON.parse(stored.payload));
    if (!isLeasedRunnerCommand(command)) throw new Error("Runner work command is invalid.");
    return command;
  }
  const paws: PawsConnection = {
    origin: controlPlaneUrl,
    ...(options.serverCa ? { serverCa: options.serverCa } : {}),
    token: () => paired().token,
  };
  const turnGrant = async ({ runId, generation }: { runId: string; generation: number }) => {
    const commandId = workCommand(runId, generation).id;
    const { token } = await api.issueRunGrant(runId, { commandId, generation });
    return token;
  };
  const codeHostRelay = createCodeHostRelay({ ...paws, grant: turnGrant });
  const gitRelay: GitRelay = createGitRelay({
    ...paws,
    async grant(target) {
      // Why: Paws knows a helper by the runner's token, so a helper has no grant.
      if (target.kind === "helper") return null;
      if (target.kind === "repository_command")
        return (await api.repositoryCommandGrant(target.commandId)).token;
      return turnGrant(target);
    },
  });
  const repositoryCommandPath = (id: string, action: string) =>
    `/v1/repository-commands/${encodeURIComponent(id)}/${action}`;
  const bundlePath = (owner: RunBundleOwner, action: string) =>
    "runId" in owner
      ? `/v1/runs/${encodeURIComponent(identifier.parse(owner.runId))}/bundles/${action}`
      : repositoryCommandPath(identifier.parse(owner.commandId), `bundles/${action}`);
  let installedPrograms: RunnerInstalledAgent[] = [];
  function heldBindings(): RunnerAccountCapability["bindings"] {
    try {
      return options.accountBindings?.() ?? [];
    } catch (caughtError1) {
      journalCaught(caughtError1, "daemon.heldBindings", null);
      return [];
    }
  }
  const credentials = commandCredentials(options.agentCredentials, now, (input) =>
    authenticated(
      "/v1/agent-credentials/refresh",
      "POST",
      input,
      undefined,
      RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS + 5000,
    ),
  );
  async function prepareCredentials(commandId: string) {
    const stored = storedCommand(commandId);
    if (!stored) throw new Error("Runner command is unknown.");
    const command = RunnerCommandSchema.parse(JSON.parse(stored.payload));
    if (externalProvider(command) || runnerCommandAccount(command))
      await credentials.prepare(command);
  }
  function tidyCredentials(live: readonly { runId: string; generation: number }[]) {
    const running = new Set(live.map(({ runId, generation }) => `${runId}:${generation}`));
    credentials.tidy((id) => {
      const row = q.select().from(pendingCommand).where(eq(pendingCommand.id, id)).get();
      if (!row) return false;
      if (row.acknowledged !== 2) return true;
      const command = RunnerCommandSchema.parse(JSON.parse(row.payload));
      return (
        command.expiresAt > now() ||
        ("generation" in command && running.has(`${command.runId}:${command.generation}`))
      );
    });
  }
  async function pollCommands(path: string) {
    const identity = paired();
    /* Why: The prune commits before it returns. Read the acknowledged commands before yielding,
     * so an acknowledgement that starts meanwhile is posted by its own call and not again here.
     * The finally awaits the prune whether or not the read throws, so its failure is never
     * unhandled.
     */
    const pruned = pruneRetired();
    let acknowledged: { id: string }[];
    try {
      acknowledged = q
        .select({ id: pendingCommand.id })
        .from(pendingCommand)
        .where(eq(pendingCommand.acknowledged, 1))
        .orderBy(sql`rowid`)
        .all();
    } finally {
      await pruned;
    }
    for (const row of acknowledged) await acknowledgeCommand(row.id);
    const response = z
      .strictObject({ commands: z.array(RunnerCommandEnvelopeSchema).max(16) })
      .parse(await authenticated(path, "GET"));
    ensureOpen();
    unchangedIdentity(identity);
    const providerBindings = heldBindings();
    const accountBindings = new Set(
      providerBindings.filter((b) => !b.provider).map((binding) => binding.bindingId),
    );
    // Why: A program can go missing after the last heartbeat, so look again before taking a turn.
    const ready = !response.commands.length
      ? []
      : installedPrograms.filter(
          (row) => row.status !== "current" || options.programReady?.(row.agent) !== false,
        );
    const rejected: RunnerCommandRejection[] = [];
    const deniedRepositories = new Set<string>();
    for (const envelope of response.commands) {
      const result = await store.transaction(function* (tx) {
        const verified = checkRunnerCommand(envelope, {
          agentRules: runnerAgentRules,
          runnerId: identity.runnerId,
          workspaceId: identity.workspaceId,
          now: now(),
          allowedRepositories: options.allowedRepositories,
          accountBindings,
          providerBindings,
          installedPrograms: ready,
          claimCommand,
        });
        if (
          verified.ok &&
          (verified.command.type === "helper") !== (path === "/v1/helper-commands")
        )
          throw new Error("Runner command arrived through the wrong queue.");
        if (verified.ok)
          yield* tx.exec(
            q
              .insert(pendingCommand)
              .values({ id: verified.command.id, payload: JSON.stringify(verified.command) }),
          );
        return verified;
      });
      if (result.ok && envelope.credential)
        credentials.receive(result.command.id, envelope.credential);
      if (!result.ok) rejected.push(result.reason);
      if (!result.ok && result.repository) deniedRepositories.add(result.repository);
    }
    return { commands: pendingCommands(), rejected, deniedRepositories: [...deniedRepositories] };
  }
  async function forgetCommands() {
    await store.transaction(function* (tx) {
      yield* tx.exec(q.delete(pendingCommand));
      yield* tx.exec(q.delete(pendingRetroCommand));
      yield* tx.exec(q.delete(commandReceipt));
    });
  }
  async function identityRefused(): Promise<boolean> {
    try {
      await send("/v1/identity", "GET");
    } catch (error) {
      if (isIdentityRejected(error)) return true;
      journalCaught(error, "daemon.identityRefused", null, "only a 403 replaces the identity");
    }
    ensureOpen();
    return false;
  }
  const api = {
    gitRelay,
    codeHostRelay,
    carriesCredential: credentials.carries,
    releaseCredentials: credentials.release,
    restoreCredentials: credentials.restore,
    prepareCredentials,
    status,
    identityRetryIn,
    identityReplaced() {
      if (!rejection || !state) return false;
      const stored = readState(options.root);
      return stored !== null && stored.token !== state.token;
    },
    capacity: () => applied,
    belowMinimum: () => belowMinimum,
    filesystems: () => options.sampleFilesystems?.() ?? [],
    ceiling: () => ceiling,
    conversationCapacity: () => conversations ?? 0,
    pendingCommands,
    pruneRetired,
    async enroll(name: string, token: string) {
      ensureOpen();
      if (state && (token === "" || !(await identityRefused()))) return status();
      const parsedName = runnerName.parse(name);
      const parsedToken = EnrollmentTokenSchema.parse(token);
      credentials.forget();
      forgetState(options.root);
      await forgetCommands();
      state = null;
      const response = await requestJson({
        origin: controlPlaneUrl,
        path: "/api/runner-enrollments",
        method: "POST",
        body: { token: parsedToken, name: parsedName },
        serverCa: options.serverCa,
      });
      ensureOpen();
      if (state) throw new Error("Runner enrollment changed while awaiting the response.");
      const approved = JoinedSchema.parse(response);
      const joined: RunnerState = {
        runnerId: approved.runnerId,
        workspaceId: approved.workspaceId,
        controlPlaneUrl,
        token: approved.runnerToken,
      };
      observedAt = 0;
      rejection = null;
      writeState(options.root, joined);
      state = joined;
      return status();
    },
    async heartbeat(
      skills?: readonly RunnerInstalledSkill[],
      runtimes?: readonly RunnerInstalledRuntime[],
      agents?: readonly RunnerInstalledAgent[],
      live?: readonly { runId: string; generation: number; renew?: false }[],
      terminated?: readonly import("../runner-protocol").RunnerTermination[],
    ) {
      const body = {
        ...options.sampleHost?.(),
        ...(options.concurrency === undefined ? {} : { capacity: applied, ceiling }),
      };
      const reported = skills && RunnerInstalledSkillsSchema.parse(skills);
      const installed = runtimes?.length
        ? RunnerInstalledRuntimesSchema.parse(runtimes)
        : undefined;
      const coding = agents && RunnerInstalledAgentsSchema.parse(agents);
      // Invariant: A health pulse names no agents, so it changes nothing that is known about them.
      if (coding !== undefined) installedPrograms = coding;
      const withSkills = reported === undefined ? body : { ...body, skills: reported };
      const withRuntimes =
        installed === undefined ? withSkills : { ...withSkills, runtimes: installed };
      /* Why: A Paws release without agents, runtimes or skills refuses the unknown field with
       * 403. Drop the newest fields one at a time so the leases still renew.
       */
      const withAgents = coding === undefined ? withRuntimes : { ...withRuntimes, agents: coding };
      const withLive = live === undefined ? withAgents : { ...withAgents, live };
      const liveAfter = observedAt;
      const attempts: unknown[] = [
        ...(live === undefined
          ? []
          : [
              {
                ...withLive,
                repositories: options.allowedRepositories ?? null,
                ...(terminated === undefined ? {} : { terminated }),
                liveAfter,
              },
            ]),
        ...(terminated === undefined
          ? []
          : [{ ...withLive, repositories: options.allowedRepositories ?? null, terminated }]),
        { ...withLive, repositories: options.allowedRepositories ?? null },
        ...(live === undefined ? [] : [withLive]),
        ...(live?.some(({ renew }) => renew === false)
          ? [{ ...withAgents, live: live.filter(({ renew }) => renew !== false) }]
          : []),
        withAgents,
        ...(coding === undefined ? [] : [withRuntimes]),
        ...(installed === undefined ? [] : [withSkills]),
        ...(reported?.some((skill) => skill.waiting)
          ? [{ ...body, skills: reported.map(({ waiting: _, ...skill }) => skill) }]
          : []),
        ...(reported === undefined ? [] : [body]),
      ];
      attempts.unshift({
        ...(attempts[0] as object),
        accounts: RunnerAccountCapabilitySchema.parse({
          protocol: options.memorySignIns?.()
            ? RUNNER_MEMORY_ACCOUNT_PROTOCOL
            : RUNNER_ACCOUNT_PROTOCOL,
          bindings: heldBindings(),
        }),
      });
      if (conversations !== undefined)
        attempts.unshift({ ...(attempts[0] as object), conversationConcurrency: conversations });
      if (body.healthFailure !== undefined)
        attempts.splice(
          0,
          attempts.length,
          ...attempts.flatMap((attempt) => {
            const { healthFailure: _, ...rest } = attempt as { healthFailure?: unknown };
            return [attempt, rest];
          }),
        );
      const upgradingTo =
        options.packageManifest && body.runnerVersion
          ? pendingPackageUpgrade(body.runnerVersion, options.packageManifest)
          : undefined;
      if (upgradingTo) attempts.unshift({ ...(attempts[0] as object), upgradingTo });
      const filesystems = options.sampleFilesystems?.();
      if (filesystems?.length) attempts.unshift({ ...(attempts[0] as object), filesystems });
      const packages = options.manageSystemPackages ? readPackageStatus(options.root) : undefined;
      if (packages !== undefined) attempts.unshift({ ...(attempts[0] as object), packages });
      if (refusedFields.length && now() - refusedAt >= HEARTBEAT_SHAPE_RETRY_MS) refusedFields = [];
      const shapes = attempts.filter(
        (attempt, index) =>
          index === attempts.length - 1 ||
          !refusedFields.some((fields) =>
            fields.every((field) => heartbeatFields(attempt).has(field)),
          ),
      );
      const tried: Set<string>[] = [];
      let reply: unknown;
      for (const [index, attempt] of shapes.entries()) {
        try {
          reply = await authenticated("/v1/heartbeat", "POST", attempt);
          const accepted = heartbeatFields(attempt);
          const learned = tried
            .map((fields) => [...fields].filter((field) => !accepted.has(field)))
            .filter((fields) => fields.length > 0);
          if (learned.length && !refusedFields.length) refusedAt = now();
          refusedFields.push(...learned);
          break;
        } catch (error) {
          if (
            index === shapes.length - 1 ||
            isIdentityRejected(error) ||
            !(error instanceof RunnerRequestError) ||
            error.status !== 403 ||
            /\bfenced\b/i.test(error.reason ?? "")
          )
            throw error;
          journalCaught(error, "daemon.heartbeat.authenticated", null);
          tried.push(heartbeatFields(attempt));
        }
      }
      const response = RunnerHeartbeatSchema.parse(reply);
      if (options.manageSystemPackages && response.packages !== undefined)
        writePackageRequests(options.root, response.packages);
      const level = response.protocolLevel?.split(".").map(Number);
      belowMinimum =
        body.runnerVersion !== undefined &&
        level?.length === 3 &&
        level.every(Number.isSafeInteger) &&
        !runnerReleaseAtLeast(body.runnerVersion, level as unknown as RunnerVersion);
      if (response.observedAt !== undefined) observedAt = Math.max(observedAt, response.observedAt);
      if (options.concurrency !== undefined && response.concurrency !== undefined)
        applied = Math.min(response.concurrency, ceiling);
      if (live) tidyCredentials(live);
      return response;
    },
    async downloadSkill(skill: RunnerSkill): Promise<Uint8Array> {
      const { name, version, sizeBytes } = RunnerSkillSchema.parse(skill);
      const identity = paired();
      const bytes = await requestBytes(
        {
          ...connection(identity),
          path: `/v1/skills/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
          method: "GET",
        },
        "application/gzip",
        Math.min(sizeBytes, RUNNER_SKILL_BUNDLE_LIMIT),
        5 * 60_000,
      );
      unchangedIdentity(identity);
      return bytes;
    },
    async postHealth(result: RunnerHealthResult) {
      const body = RunnerHealthResultSchema.parse(result);
      return RunnerEventReceiptSchema.parse(await authenticated("/v1/health", "POST", body));
    },
    async postStorageReport(report: RunnerStorageReport) {
      const body = RunnerStorageReportSchema.parse(report);
      return z
        .strictObject({ duplicate: z.boolean() })
        .parse(await authenticated("/v1/storage-report", "POST", body));
    },
    async postHostMetrics(report: RunnerHostMetrics) {
      const body = RunnerHostMetricsSchema.parse(report);
      return z
        .object({ intervalMs: z.number().int().min(5_000).max(3_600_000) })
        .parse(await authenticated("/v1/host-metrics", "POST", body, undefined, 10_000));
    },
    async issueVmHost(
      running: string[],
      refused: IssueVmSleepRefusal[] = [],
      disks?: string[],
    ): Promise<IssueVmHostView> {
      const checked = { running, sleepCheck: true, ...(refused.length > 0 ? { refused } : {}) };
      const bodies: object[] = [
        ...(disks === undefined ? [] : [{ ...checked, disks }]),
        checked,
        { running },
      ];
      for (const [index, body] of bodies.entries()) {
        try {
          return IssueVmHostViewSchema.parse(
            await authenticated(`/v1/issue-vms?${ISSUE_VM_DISKS_QUERY}`, "POST", body),
          );
        } catch (error) {
          const refusedBody = error instanceof RunnerRequestError && error.status === 400;
          if (!refusedBody || index === bodies.length - 1) throw error;
          if ("disks" in body) journal(`issue_vm_disks_refused count=${disks?.length ?? 0}`);
        }
      }
      throw new Error("The unit report was not sent.");
    },
    async postStorageCleanup(result: RunnerStorageCleanupResult) {
      const body = RunnerStorageCleanupResultSchema.parse(result);
      return z
        .strictObject({ duplicate: z.boolean() })
        .parse(await authenticated("/v1/storage-cleanup", "POST", body));
    },
    async uploadArtifact(runId: string, chunk: RunnerArtifactChunk, grantToken: string) {
      identifier.parse(runId);
      const body = RunnerArtifactChunkSchema.parse(chunk);
      RunnerGrantTokenSchema.parse(grantToken);
      return z
        .strictObject({ ok: z.literal(true) })
        .parse(
          await authenticated(
            `/v1/runs/${encodeURIComponent(runId)}/artifacts`,
            "POST",
            body,
            grantToken,
          ),
        );
    },
    async uploadBundle(owner: RunBundleOwner, chunk: RunBundleChunk, grantToken: string) {
      const body = RunBundleChunkSchema.parse(chunk);
      RunnerGrantTokenSchema.parse(grantToken);
      const receipt = z
        .strictObject({ offset: z.number().int().positive(), duplicate: z.boolean() })
        .parse(await authenticated(bundlePath(owner, "chunks"), "POST", body, grantToken));
      if (receipt.offset !== body.offset + Buffer.from(body.data, "base64").byteLength)
        throw new Error("Run bundle receipt offset is invalid.");
      return receipt;
    },
    async finishBundle(owner: RunBundleOwner, finish: RunBundleFinish, grantToken: string) {
      const body = RunBundleFinishSchema.parse(finish);
      RunnerGrantTokenSchema.parse(grantToken);
      const receipt = RunBundleReceiptSchema.parse(
        await authenticated(bundlePath(owner, "finish"), "POST", body, grantToken, 55_000),
      );
      const { id: _, ...sealed } = receipt;
      const { kind, sequence, sizeBytes, sha256, candidateSha } = finish;
      const sent = { kind, sequence, sizeBytes, sha256, candidateSha };
      const address = finish.kind === "rebase" ? {} : { generation: finish.generation };
      if (!Bun.deepEquals(sealed, { ...sent, ...address }))
        throw new Error("Run bundle receipt is invalid.");
      return receipt;
    },
    async bundlePublication(owner: RunBundleOwner, receiptId: string, grantToken: string) {
      identifier.parse(receiptId);
      RunnerGrantTokenSchema.parse(grantToken);
      const path = bundlePath(owner, `${encodeURIComponent(receiptId)}/publication`);
      return RunPublicationSchema.parse(await authenticated(path, "GET", undefined, grantToken));
    },
    async uploadTranscript(runId: string, chunk: RunnerTranscriptChunk, grantToken: string) {
      identifier.parse(runId);
      const body = RunnerTranscriptChunkSchema.parse(chunk);
      RunnerGrantTokenSchema.parse(grantToken);
      const receipt = z
        .strictObject({
          offset: z.number().int().nonnegative().max(RUNNER_TRANSCRIPT_MAX_BYTES),
          duplicate: z.boolean(),
        })
        .parse(
          await authenticated(
            `/v1/runs/${encodeURIComponent(runId)}/transcript/chunks`,
            "POST",
            body,
            grantToken,
          ),
        );
      if (receipt.offset !== body.offset + Buffer.from(body.data, "base64").byteLength)
        throw new Error("Runner transcript receipt offset is invalid.");
      return receipt;
    },
    async finishTranscript(runId: string, finish: RunnerTranscriptFinish, grantToken: string) {
      identifier.parse(runId);
      const body = RunnerTranscriptFinishSchema.parse(finish);
      RunnerGrantTokenSchema.parse(grantToken);
      return z
        .strictObject({ uri: z.string().min(1).max(8192) })
        .parse(
          await authenticated(
            `/v1/runs/${encodeURIComponent(runId)}/transcript/finish`,
            "POST",
            body,
            grantToken,
          ),
        );
    },
    async uploadSession(runId: string, chunk: AgentSessionChunk, grantToken: string) {
      identifier.parse(runId);
      const body = AgentSessionChunkSchema.parse(chunk);
      RunnerGrantTokenSchema.parse(grantToken);
      const receipt = z
        .strictObject({
          offset: z.number().int().nonnegative().max(AGENT_SESSION_MAX_BYTES),
          duplicate: z.boolean(),
        })
        .parse(
          await authenticated(
            `/v1/runs/${encodeURIComponent(runId)}/session/chunks`,
            "POST",
            body,
            grantToken,
          ),
        );
      if (receipt.offset !== body.offset + Buffer.from(body.data, "base64").byteLength)
        throw new Error("Agent session receipt offset is invalid.");
      return receipt;
    },
    async finishSession(runId: string, finish: AgentSessionFinish, grantToken: string) {
      identifier.parse(runId);
      const body = AgentSessionFinishSchema.parse(finish);
      RunnerGrantTokenSchema.parse(grantToken);
      const receipt = z
        .strictObject({
          generation: z.number().int().positive(),
          sizeBytes: z.number().int().nonnegative(),
          sha256: z.string(),
        })
        .parse(
          await authenticated(
            `/v1/runs/${encodeURIComponent(runId)}/session/finish`,
            "POST",
            body,
            grantToken,
          ),
        );
      if (
        receipt.generation !== body.generation ||
        receipt.sizeBytes !== body.sizeBytes ||
        receipt.sha256 !== body.sha256
      )
        throw new Error("Agent session receipt is invalid.");
      return receipt;
    },
    async readSession(
      runId: string,
      read: AgentSessionRead,
      grantToken: string,
      output: number,
      maxBytes: number,
    ) {
      ensureOpen();
      identifier.parse(runId);
      const body = AgentSessionReadSchema.parse(read);
      RunnerGrantTokenSchema.parse(grantToken);
      const identity = paired();
      const digest = createHash("sha256");
      let sizeBytes = 0;
      const headers = await requestStream(
        {
          ...connection(identity),
          path: `/v1/runs/${encodeURIComponent(runId)}/session/read`,
          method: "POST",
          body,
          runGrant: grantToken,
        },
        "application/octet-stream",
        Math.min(maxBytes, AGENT_SESSION_MAX_BYTES),
        (chunk) => {
          digest.update(chunk);
          sizeBytes += chunk.length;
          for (let written = 0; written < chunk.length;)
            written += writeSync(output, chunk, written);
        },
        30 * 60_000,
      );
      unchangedIdentity(identity);
      const sent = headers["x-paws-session-sha256"];
      return {
        sizeBytes,
        sha256: digest.digest("hex"),
        sentSha256: typeof sent === "string" ? sent : null,
      };
    },
    async readInputs(command: RunnerCommand, getGrant: () => Promise<string>, signal: AbortSignal) {
      ensureOpen();
      const input = RunnerCommandSchema.parse(command);
      if (input.type !== "run" && input.type !== "review" && input.type !== "checks")
        throw new Error("Runner input command is invalid");
      const stored = storedCommand(input.id);
      if (
        !stored ||
        JSON.stringify(RunnerCommandSchema.parse(JSON.parse(stored.payload))) !==
          JSON.stringify(input)
      )
        throw new Error("Runner input command is unknown");
      return downloadRunnerInputs(
        input,
        getGrant,
        (channel, body, token) => {
          RunnerGrantTokenSchema.parse(token);
          return authenticated(
            `/v1/runs/${encodeURIComponent(input.runId)}/${channel}/read`,
            "POST",
            body,
            token,
          );
        },
        signal,
      );
    },
    async issueRunGrant(runId: string, request: RunnerGrantRequest) {
      identifier.parse(runId);
      const body = RunnerGrantRequestSchema.parse(request);
      const grant = RunnerGrantSchema.parse(
        await authenticated(`/v1/runs/${encodeURIComponent(runId)}/grant`, "POST", body),
      );
      if (grant.expiresAt <= now()) throw new Error("Runner work grant is expired.");
      return grant;
    },
    async sendEvent(delivery: RunnerEventDelivery, token: string) {
      const body = RunnerEventDeliverySchema.parse(delivery);
      RunnerGrantTokenSchema.parse(token);
      return RunnerEventReceiptSchema.parse(await authenticated("/v1/events", "POST", body, token));
    },
    async postResult(runId: string, generation: number, result: RunnerResult, grantToken: string) {
      identifier.parse(runId);
      RunnerGrantTokenSchema.parse(grantToken);
      const post = async (sent: RunnerResult) =>
        RunnerEventReceiptSchema.parse(
          await authenticated(
            `/v1/runs/${encodeURIComponent(runId)}/result`,
            "POST",
            RunnerResultDeliverySchema.parse({ generation, result: sent }),
            grantToken,
          ),
        );
      try {
        return await post(result);
      } catch (error) {
        if (
          !result.missingObjects ||
          !(error instanceof RunnerRequestError && error.status === 403)
        )
          throw error;
        const { missingObjects: _, ...generic } = result;
        return post(generic);
      }
    },
    async answers(runId: string, generation: number, after: number, grantToken: string) {
      identifier.parse(runId);
      const body = RunnerAnswersRequestSchema.parse({ generation, after });
      RunnerGrantTokenSchema.parse(grantToken);
      const response = RunnerAnswersSchema.parse(
        await authenticated(
          `/v1/runs/${encodeURIComponent(runId)}/answers`,
          "POST",
          body,
          grantToken,
        ),
      );
      let previous = after;
      for (const answer of response.answers) {
        if (answer.sequence <= previous) throw new Error("Runner answer sequence is invalid.");
        previous = answer.sequence;
      }
      return response;
    },
    async followUps(runId: string, generation: number, after: number, grantToken: string) {
      identifier.parse(runId);
      const body = RunnerAnswersRequestSchema.parse({ generation, after });
      RunnerGrantTokenSchema.parse(grantToken);
      const response = RunnerFollowUpsSchema.parse(
        await authenticated(
          `/v1/runs/${encodeURIComponent(runId)}/follow-ups`,
          "POST",
          body,
          grantToken,
        ),
      );
      let previous = after;
      for (const followUp of response.followUps) {
        if (followUp.sequence <= previous) throw new Error("Runner follow-up sequence is invalid.");
        previous = followUp.sequence;
      }
      return response;
    },
    async addedRepository(
      runId: string,
      generation: number,
      grantToken: string,
      repository: string,
    ) {
      const command = workCommand(runId, generation);
      if (command.type !== "run" || !command.addRepositories)
        throw new Error("Runner work takes no added repositories.");
      RunnerGrantTokenSchema.parse(grantToken);
      return z
        .strictObject({ commit: z.string().regex(/^[a-f0-9]{40}$/) })
        .parse(
          await authenticated(
            `/v1/runs/${encodeURIComponent(runId)}/repository`,
            "POST",
            { generation, repository: RunnerRepositoryIdSchema.parse(repository) },
            grantToken,
          ),
        );
    },
    async repositoryCommandGrant(id: string) {
      const command = repositoryCommand(id);
      const grant = RunnerGrantSchema.parse(
        await authenticated(repositoryCommandPath(command.id, "grant"), "POST", {}),
      );
      if (grant.expiresAt <= now()) throw new Error("Runner repository command grant is expired.");
      return grant;
    },
    async postRepositoryCommandResult(id: string, result: RunnerRepositoryCommandResult) {
      const command = repositoryCommand(id);
      const body = RunnerRepositoryCommandResultSchema.parse(result);
      return RunnerEventReceiptSchema.parse(
        await authenticated(repositoryCommandPath(command.id, "result"), "POST", body),
      );
    },
    pollCommands: () =>
      pollCommands("/v1/commands?closeoutStopLimits=1&testRetries=1&providerLaunch=1"),
    pollHelperCommands: () => pollCommands("/v1/helper-commands"),
    async helperLease(id: string) {
      helperCommand(id, true);
      const result = z
        .strictObject({ expiresAt: z.number().int().nonnegative() })
        .parse(
          await authenticated(`/v1/helper-commands/${encodeURIComponent(id)}/lease`, "POST", {}),
        );
      if (result.expiresAt <= now())
        throw new Error("Runner helper lease differs from the admitted command.");
      return result;
    },
    async postHelperResult(result: RunnerHelperResult) {
      const valid = RunnerHelperResultSchema.parse(result);
      helperCommand(valid.commandId, true);
      return RunnerEventReceiptSchema.parse(
        await authenticated(
          `/v1/helper-commands/${encodeURIComponent(valid.commandId)}/result`,
          "POST",
          valid,
        ),
      );
    },
    acknowledgeCommand,
    close() {
      if (closed) return;
      closed = true;
      credentials.cancel();
      db.close();
    },
  };
  return api;
}

export type RunnerDaemon = ReturnType<typeof openRunnerDaemon>;
export type RunBundleOwner = Readonly<{ runId: string } | { commandId: string }>;
