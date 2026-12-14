import { journal, journalCaught } from "../journal";
import { createHash, type KeyObject } from "node:crypto";
import { join } from "node:path";
import { chmodSync, writeSync } from "node:fs";
import { z } from "zod";
import { openDatabase, sqliteDb, type Q } from "../runner-journal";
import type { Changes } from "bun:sqlite";
import { and, desc, eq, gt, inArray, lt, notInArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readPackageStatus, writePackageRequests } from "./packages";
import { createCommandStore } from "./commands-ddl";
import { attachCredentialStore } from "./credential-store";
import {
  ISSUE_VM_DISKS_QUERY,
  IssueVmHostViewSchema,
  type IssueVmHostView,
  type IssueVmSleepRefusal,
} from "./issue-vm-machines";
import {
  agentCredential,
  commandReceipt,
  pendingCommand,
  pendingRetroCommand,
  retroAttempt,
} from "./commands-schema";
import { describeRunnerCertificate } from "../runner-identity";
import {
  RUNNER_ACCOUNT_PROTOCOL,
  RUNNER_MEMORY_ACCOUNT_PROTOCOL,
  RunnerAccountCapabilitySchema,
  RunnerAgentCredentialSchema,
  accessCredentialExpiry,
  RunnerAgentCredentialFilesSchema,
  RunnerAgentCredentialReceiptSchema,
  RunnerCredentialRefreshReplySchema,
  RUNNER_CREDENTIAL_REFRESH_MS,
  RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS,
  rotatingRunnerCredential,
  agentCredentialContext,
  agentCredentialReturnContext,
  agentCredentialDigest,
  openForRunner,
  sealForRunner,
  runnerCommandAccount,
  type RunnerAgentCredential,
  type RunnerAgentCredentialFiles,
  type RunnerAgentCredentialStore,
  type RunnerCodingAgent,
  type RunnerAccountCapability,
  RunnerCommandSchema,
  RunnerRepositoryNameSchema,
  RunnerArtifactChunkSchema,
  RunnerHealthResultSchema,
  RunnerHelperResultSchema,
  RunnerHostMetricsSchema,
  RunnerStorageCleanupResultSchema,
  RunnerStorageReportSchema,
  RunnerRepositoryCommandResultSchema,
  RunnerRetroCommandSchema,
  RunnerRetroInputRequestSchema,
  RunnerRetroTranscriptRequestSchema,
  RunnerRetroResultSchema,
  SignedRunnerCommandSchema,
  verifyRunnerCommand,
  verifyRunnerRetroCommand,
  type RunnerCommand,
  type RunnerArtifactChunk,
  type RunnerCommandRejection,
  type RunnerCommandVerification,
  type RunnerHealthResult,
  type RunnerHelperResult,
  type RunnerHostMetrics,
  type RunnerStorageCleanupResult,
  type RunnerStorageReport,
  type RunnerAgentUser,
  type RunnerHostStatus,
  type RunnerFilesystem,
  type RunnerRepositoryCommand,
  type RunnerRepositoryCommandResult,
  type RunnerRetroCommand,
  type RunnerRetroCommandRejection,
  type RunnerRetroInputRequest,
  type RunnerRetroTranscriptRequest,
  type RunnerRetroResult,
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
  RunBundleChunkReceiptSchema,
  RunBundleChunkSchema,
  RunBundleFinishSchema,
  RunBundleReceiptSchema,
  type RunBundleChunk,
  type RunBundleFinish,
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
import {
  ApprovedIdentitySchema,
  identifier,
  localKey,
  prepareState,
  readState,
  retireIdentity,
  trustedSigningKeys,
  validateIdentity,
  writeState,
  type PairedState,
} from "./state";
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
  RunnerRepositoryAccessSchema,
  RunnerRepositoryCommandCredentialSchema,
  RunnerRepositoryCredentialSchema,
  RunnerGitHubReadCredentialSchema,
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
/** The enrollment token a member minted: 32 random bytes in base64url. */
export const EnrollmentTokenSchema = z
  .string()
  .min(16)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/);

class CredentialUnavailable extends Error {}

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
  runnerApiUrl: string;
  serverCa?: string;
  trustedKeys?: ReadonlyMap<string, KeyObject>;
  allowedRepositories?: readonly string[];
  concurrency?: number;
  conversationConcurrency?: number;
  agentUser?: RunnerAgentUser;
  packageManifest?: string;
  manageSystemPackages?: boolean;
  now?: () => number;
  /** Host metrics sent with every heartbeat. */
  sampleHost?: () => RunnerHostStatus;
  sampleFilesystems?: () => RunnerFilesystem[];
  accountBindings?: () => RunnerAccountCapability["bindings"];
  agentCredentials?: RunnerAgentCredentialStore;
  refreshAgentCredential?: (
    agent: "claude" | "codex",
    files: RunnerAgentCredentialFiles,
  ) => Promise<RunnerAgentCredentialFiles>;
  credentialStore?: string;
  memorySignIns?: () => boolean;
  log?: (line: string) => void;
};

export function openRunnerDaemon(options: RunnerDaemonOptions) {
  /** The config value is the host's ceiling; Paws chooses the applied value up to it. */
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
  const origins = {
    controlPlaneUrl: httpsOrigin(options.controlPlaneUrl),
    runnerApiUrl: httpsOrigin(options.runnerApiUrl),
  };
  const now = options.now ?? Date.now;
  const pins = options.trustedKeys ? new Map(options.trustedKeys) : undefined;
  if (pins)
    for (const key of pins.values())
      if (key.type !== "public" || key.asymmetricKeyType !== "ed25519")
        throw new Error("Runner job signing pins must be Ed25519 public keys.");
  let state = readState(options.root);
  let closed = false;
  let observedAt = 0;
  let belowMinimum = false;
  let rejection: { error: RunnerRequestError; attemptAt: number } | null = null;
  let refusedFields: string[][] = [];
  let refusedAt = 0;
  if (
    state &&
    (state.controlPlaneUrl !== origins.controlPlaneUrl ||
      state.runnerApiUrl !== origins.runnerApiUrl)
  )
    throw new Error("Runner endpoint origins do not match the paired state.");
  if (state?.phase === "paired") validateIdentity(options.root, state, now(), true);
  const dbPath = join(options.root, "commands.db");
  const db = openDatabase(dbPath);
  chmodSync(dbPath, 0o600);
  if (options.credentialStore)
    try {
      attachCredentialStore(db, options.credentialStore, `${dbPath}.scrubbing`);
    } catch (error) {
      db.close();
      const failure = error as NodeJS.ErrnoException;
      if (failure.code === "ENOENT" && failure.path === options.credentialStore)
        throw new Error("Runner credential store must be a private tmpfs folder.", {
          cause: error,
        });
      throw error;
    }
  createCommandStore(db, options.credentialStore ? "credentials" : "main");
  const memorySignIns = options.credentialStore ? options.memorySignIns : undefined;
  const store = sqliteDb(db);
  const q = drizzle(db);
  const changes = (query: { run(): unknown }) => (query.run() as Changes).changes;
  const storedCommand = (id: string) =>
    q
      .select({ payload: pendingCommand.payload })
      .from(pendingCommand)
      .where(eq(pendingCommand.id, id))
      .get();
  const claimCommand = (id: string, expiresAt: number) =>
    changes(q.insert(commandReceipt).values({ id, expiresAt }).onConflictDoNothing()) === 1;
  const markRetroDelivered = (id: string) =>
    q.update(pendingRetroCommand).set({ delivered: 1 }).where(eq(pendingRetroCommand.id, id)).run();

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
      const retros = yield* tx.all(
        q
          .delete(pendingRetroCommand)
          .where(
            and(eq(pendingRetroCommand.delivered, 1), inArray(pendingRetroCommand.id, expired)),
          )
          .returning({ id: pendingRetroCommand.id }),
      );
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
              notInArray(
                commandReceipt.id,
                q.select({ id: pendingRetroCommand.id }).from(pendingRetroCommand),
              ),
            ),
          )
          .returning({ id: commandReceipt.id }),
      );
      return commands.length + retros.length + receipts.length;
    });
  }
  function ensureOpen() {
    if (closed) throw new Error("Runner daemon is closed.");
  }
  function paired(): PairedState {
    ensureOpen();
    if (state?.phase !== "paired") throw new Error("Runner is not paired.");
    validateIdentity(options.root, state, now());
    return state;
  }
  function unchangedIdentity(identity: PairedState) {
    const current = paired();
    if (current.runnerId !== identity.runnerId || current.workspaceId !== identity.workspaceId)
      throw new Error("Runner identity changed while awaiting the response.");
  }
  function common() {
    if (!state) throw new Error("Runner identity is not prepared.");
    return { ...origins, csr: state.csr };
  }
  function status() {
    ensureOpen();
    if (!state || state.phase === "prepared") return { phase: "unpaired" as const };
    const certificate = describeRunnerCertificate(state.certificate);
    return {
      phase: certificate.notAfter <= now() ? ("expired" as const) : ("paired" as const),
      runnerId: state.runnerId,
      workspaceId: state.workspaceId,
      fingerprint: certificate.fingerprint,
      expiresAt: certificate.notAfter,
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
            `This runner's identity is no longer known to ${origins.controlPlaneUrl}. Add it again from Runners and run the command there.`,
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
      {
        origin: origins.runnerApiUrl,
        path,
        method,
        body,
        runGrant,
        serverCa: options.serverCa,
        identity: { certificate: identity.certificate, key: localKey(options.root) },
      },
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
  const repositoryCommandPath = (id: string, action: string) =>
    `/v1/repository-commands/${encodeURIComponent(id)}/${action}`;
  function heldBindings(): RunnerAccountCapability["bindings"] {
    try {
      return options.accountBindings?.() ?? [];
    } catch (caughtError1) {
      journalCaught(caughtError1, "daemon.heldBindings", null);
      return [];
    }
  }
  const credentialFiles = (text: string) =>
    RunnerAgentCredentialFilesSchema.parse(JSON.parse(text));
  const heldContext = (bindingId: string) => `paws-agent-credential-held:${bindingId}`;
  const sealHeld = (bindingId: string, files: RunnerAgentCredentialFiles) =>
    sealForRunner(paired().certificate, JSON.stringify(files), heldContext(bindingId));
  const openHeld = (bindingId: string, sealed: string) =>
    credentialFiles(openForRunner(localKey(options.root), sealed, heldContext(bindingId)));
  const credentialFailures = new Map<string, number>();
  function* receiveCredential(
    tx: Q,
    command: RunnerCommand | RunnerRetroCommand,
    credential: RunnerAgentCredential,
  ) {
    const named = runnerCommandAccount(command);
    const files = options.agentCredentials;
    if (!named || !files || !credential.sealed) return;
    const { accountId, bindingId } = named.account;
    const where = eq(agentCredential.bindingId, bindingId);
    const stored = q.select().from(agentCredential).where(where).get();
    if (stored && stored.accountId !== accountId) throw new Error("Agent account binding changed.");
    const moved = stored !== undefined && credential.version > stored.version;
    let held = moved ? undefined : stored;
    let written: RunnerAgentCredentialFiles = [];
    try {
      const context = agentCredentialContext(command.id, accountId, credential.version);
      written = credentialFiles(openForRunner(localKey(options.root), credential.sealed, context));
      if (!written.length) return;
      if (held?.files) {
        const previous = openHeld(bindingId, held.files);
        if (
          written.length &&
          accessCredentialExpiry(written) !== null &&
          credential.version >= held.version
        )
          held = undefined;
        else written = previous;
      }
      const rotating = options.refreshAgentCredential && rotatingRunnerCredential(written);
      if (written.length) files.write(named.account, named.agent, rotating ? [] : written);
    } catch (error) {
      const logged = credentialFailures.get(bindingId);
      if (logged === undefined || now() - logged >= 3_600_000) {
        credentialFailures.set(bindingId, now());
        journalCaught(error, "daemon.receiveCredential", null);
      }
      if (!held) files.remove(named.account, named.agent);
      throw new CredentialUnavailable();
    }
    if (held) {
      const commands = JSON.stringify([...(JSON.parse(held.commands) as string[]), command.id]);
      yield* tx.exec(q.update(agentCredential).set({ commands }).where(where));
      return;
    }
    if (stored) {
      yield* tx.exec(
        q
          .update(agentCredential)
          .set({
            version: credential.version,
            digest: agentCredentialDigest(written),
            commands: JSON.stringify([...(JSON.parse(stored.commands) as string[]), command.id]),
            files: written.length ? sealHeld(bindingId, written) : null,
            upload: null,
            latest: null,
          })
          .where(where),
      );
      return;
    }
    yield* tx.exec(
      q.insert(agentCredential).values({
        bindingId,
        accountId,
        agent: named.agent,
        version: credential.version,
        digest: agentCredentialDigest(written),
        commands: JSON.stringify([command.id]),
        ...(written.length ? { files: sealHeld(bindingId, written) } : {}),
      }),
    );
  }
  function heldCredential(commandId: string) {
    return q
      .select()
      .from(agentCredential)
      .all()
      .find((row) => (JSON.parse(row.commands) as string[]).includes(commandId));
  }
  function restoreCredentials(commandId: string) {
    const row = heldCredential(commandId);
    const credentials = options.agentCredentials;
    if (!row?.files || !credentials) return;
    const account = { accountId: row.accountId, bindingId: row.bindingId };
    try {
      const held = openHeld(row.bindingId, row.files);
      if (options.refreshAgentCredential && rotatingRunnerCredential(held)) return;
      credentials.write(account, row.agent as RunnerCodingAgent, held);
    } catch (error) {
      journalCaught(error, "daemon.restoreCredentials", null);
    }
  }
  const installedAccess = new Map<string, { version: number; expiresAt: number }>();
  async function prepareCredentials(commandId: string) {
    const row = heldCredential(commandId);
    const refresh = options.refreshAgentCredential;
    const credentials = options.agentCredentials;
    if (!row?.files || !credentials || !refresh) return;
    if (!rotatingRunnerCredential(openHeld(row.bindingId, row.files))) return;
    const { accountId, bindingId } = row;
    const input = { accountId, commandId };
    const request = async (afterVersion?: number) =>
      RunnerCredentialRefreshReplySchema.parse(
        await authenticated(
          "/v1/agent-credentials/refresh",
          "POST",
          { ...input, afterVersion },
          undefined,
          5_000,
        ),
      );
    const open = (reply: { version: number; sealed: string }) =>
      credentialFiles(
        openForRunner(
          localKey(options.root),
          reply.sealed,
          agentCredentialContext(commandId, accountId, reply.version),
        ),
      );
    const deadline = performance.now() + RUNNER_CREDENTIAL_REFRESH_MS + 5_000;
    while (performance.now() < deadline) {
      const requestedAt = performance.now();
      let reply = await request();
      if (reply.state === "wait") {
        await Bun.sleep(250);
        continue;
      }
      if (reply.state === "refresh") {
        const version = reply.version;
        try {
          if (
            RUNNER_CREDENTIAL_REFRESH_MS - (performance.now() - requestedAt) <=
            RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS + 5_000
          )
            throw new Error("Agent sign-in refresh lease is too close to expiry.");
          const leased = open(reply);
          const oauth = rotatingRunnerCredential(leased);
          if (!oauth || oauth.agent !== row.agent) throw new Error("Invalid leased agent sign-in.");
          const files = await refresh(oauth.agent, leased);
          const receipt = RunnerAgentCredentialReceiptSchema.parse(
            await authenticated(
              "/v1/agent-credentials/refresh-result",
              "POST",
              { ...input, leaseId: reply.leaseId, files },
              undefined,
              5_000,
            ),
          );
          if (receipt.result !== "written") throw new Error("Agent sign-in refresh was fenced.");
        } catch {
          journalCaught("Agent sign-in refresh failed.", "daemon.prepareCredentials.refresh", null);
        }
        reply = await request(version);
      }
      if (reply.state !== "ready")
        throw new Error("Agent sign-in refresh failed. Retry or sign in again.");
      const ready = open(reply);
      if (rotatingRunnerCredential(ready))
        throw new Error("A refresh token cannot be used for agent work.");
      const expiresAt = accessCredentialExpiry(ready);
      if (expiresAt === null) throw new Error("Missing leased access token expiry.");
      if (reply.version < (installedAccess.get(bindingId)?.version ?? row.version)) return;
      if (!heldCredential(commandId)) throw new CredentialUnavailable();
      credentials.write({ accountId, bindingId }, row.agent as RunnerCodingAgent, ready, true);
      installedAccess.set(bindingId, { version: reply.version, expiresAt });
      return;
    }
    throw new Error("Timed out waiting for the agent sign-in refresh.");
  }
  function returnCredentials(commandId: string, executionId: string, written: Buffer | null) {
    const row = heldCredential(commandId);
    if (!row) return;
    const account = { accountId: row.accountId, bindingId: row.bindingId };
    let returned = written;
    try {
      returned = options.agentCredentials?.readReturned?.(account, executionId) ?? written;
    } catch (error) {
      journalCaught(error, "daemon.returnCredentials.readReturned", null);
      return;
    }
    recordReturned(row, commandId, executionId, returned);
    try {
      options.agentCredentials?.dropReturned?.(account, executionId);
    } catch (error) {
      journalCaught(error, "daemon.returnCredentials.dropReturned", null);
    }
  }
  function recordReturned(
    row: NonNullable<ReturnType<typeof heldCredential>>,
    commandId: string,
    executionId: string,
    returned: Buffer | null,
  ) {
    const commands = JSON.stringify(
      (JSON.parse(row.commands) as string[]).filter((id) => id !== commandId),
    );
    const where = eq(agentCredential.bindingId, row.bindingId);
    if (row.files) {
      const held = openHeld(row.bindingId, row.files);
      if (
        (options.refreshAgentCredential && rotatingRunnerCredential(held)) ||
        accessCredentialExpiry(held) !== null
      ) {
        q.update(agentCredential).set({ commands }).where(where).run();
        return;
      }
    }
    let files: RunnerAgentCredentialFiles;
    try {
      if (returned === null) throw new Error("credentials.json is missing");
      files = credentialFiles(
        openForRunner(
          localKey(options.root),
          returned.toString("utf8"),
          agentCredentialReturnContext(executionId),
        ),
      );
    } catch (error) {
      journal(
        `runner.agent_credential.not_returned binding=${row.bindingId} command=${commandId} reason=${error instanceof Error ? error.message : "unreadable"}`,
      );
      q.update(agentCredential).set({ commands }).where(where).run();
      return;
    }
    const newest = row.latest ?? row.upload;
    const known = newest ? agentCredentialDigest(openHeld(row.bindingId, newest)) : row.digest;
    const changed = files.length > 0 && agentCredentialDigest(files) !== known;
    q.update(agentCredential)
      .set({
        commands,
        ...(files.length ? { files: sealHeld(row.bindingId, files) } : {}),
        ...(changed ? { latest: sealHeld(row.bindingId, files) } : {}),
      })
      .where(where)
      .run();
  }
  let syncing: Promise<void> | undefined;
  function syncCredentials(live: readonly { runId: string; generation: number }[]) {
    syncing ??= uploadCredentials(live).finally(() => {
      syncing = undefined;
    });
    return syncing;
  }
  async function uploadCredentials(live: readonly { runId: string; generation: number }[]) {
    const files = options.agentCredentials;
    if (!files) return;
    const running = new Set(live.map(({ runId, generation }) => `${runId}:${generation}`));
    const waiting = (id: string) => {
      const retro = q
        .select({ delivered: pendingRetroCommand.delivered, expiresAt: commandReceipt.expiresAt })
        .from(pendingRetroCommand)
        .innerJoin(commandReceipt, eq(commandReceipt.id, pendingRetroCommand.id))
        .where(eq(pendingRetroCommand.id, id))
        .get();
      if (retro) return retro.delivered === 0 && retro.expiresAt > now();
      const row = q.select().from(pendingCommand).where(eq(pendingCommand.id, id)).get();
      if (!row) return false;
      if (row.acknowledged !== 2) return true;
      const command = RunnerCommandSchema.parse(JSON.parse(row.payload));
      return (
        command.expiresAt > now() ||
        ("generation" in command && running.has(`${command.runId}:${command.generation}`))
      );
    };
    const renewals: Promise<void>[] = [];
    try {
      for (const { bindingId } of q
        .select({ bindingId: agentCredential.bindingId })
        .from(agentCredential)
        .all()) {
        const where = eq(agentCredential.bindingId, bindingId);
        try {
          for (;;) {
            const row = q.select().from(agentCredential).where(where).get();
            if (!row) break;
            const held = row.files ? openHeld(bindingId, row.files) : [];
            const account = { accountId: row.accountId, bindingId };
            const commandId = (JSON.parse(row.commands) as string[]).find(waiting);
            const rotating = options.refreshAgentCredential && rotatingRunnerCredential(held);
            const expiry = accessCredentialExpiry(held);
            if ((rotating || expiry !== null) && !commandId && !files.busy(account)) {
              installedAccess.delete(bindingId);
              files.remove(account, row.agent as RunnerCodingAgent);
              q.delete(agentCredential).where(where).run();
              break;
            }
            if (rotating) {
              if (commandId && (installedAccess.get(bindingId)?.expiresAt ?? 0) <= now() + 60_000)
                renewals.push(
                  prepareCredentials(commandId).catch((error) =>
                    journalCaught(error, "daemon.syncCredentials", null),
                  ),
                );
              break;
            }
            if (expiry !== null) {
              if (expiry > now() + 600_000) break;
              const fresh = RunnerAgentCredentialSchema.parse(
                await authenticated("/v1/agent-credentials/current", "POST", {
                  accountId: row.accountId,
                }),
              );
              if (!fresh.sealed || fresh.version < row.version) break;
              const updated = credentialFiles(
                openForRunner(
                  localKey(options.root),
                  fresh.sealed,
                  agentCredentialContext("current", row.accountId, fresh.version),
                ),
              );
              if (accessCredentialExpiry(updated) === null)
                throw new Error("Invalid access credential");
              files.write(account, row.agent as RunnerCodingAgent, updated);
              q.update(agentCredential)
                .set({
                  version: fresh.version,
                  files: sealHeld(bindingId, updated),
                  digest: agentCredentialDigest(updated),
                  upload: null,
                  latest: null,
                })
                .where(where)
                .run();
              break;
            }
            if (row.upload === null && row.latest !== null) {
              q.update(agentCredential)
                .set({ upload: row.latest, latest: null })
                .where(where)
                .run();
              continue;
            }
            if (row.upload !== null) {
              const sent = openHeld(bindingId, row.upload);
              const { result } = RunnerAgentCredentialReceiptSchema.parse(
                await authenticated("/v1/agent-credentials", "POST", {
                  accountId: row.accountId,
                  version: row.version + 1,
                  files: sent,
                }),
              );
              if (result !== "written") {
                journal(`runner.agent_credential.kept binding=${bindingId} result=${result}`);
                break;
              }
              q.update(agentCredential)
                .set({
                  version: row.version + 1,
                  digest: agentCredentialDigest(sent),
                  upload: null,
                })
                .where(where)
                .run();
              continue;
            }
            if (commandId || files.busy(account)) break;
            files.remove(account, row.agent as RunnerCodingAgent);
            q.delete(agentCredential).where(where).run();
            break;
          }
        } catch (error) {
          journalCaught(error, "daemon.syncCredentials", null);
        }
      }
    } catch (error) {
      journalCaught(error, "daemon.uploadCredentials", null);
    }
    await Promise.all(renewals);
  }
  async function pollCommands(path: string) {
    const identity = paired();
    trustedSigningKeys(identity, pins);
    // The prune commits before it returns. Read the acknowledged commands before yielding, so an
    // acknowledgement that starts meanwhile is posted by its own call and not again here. The
    // finally awaits the prune whether or not the read throws, so its failure is never unhandled.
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
      .strictObject({ commands: z.array(SignedRunnerCommandSchema).max(16) })
      .parse(await authenticated(path, "GET"));
    ensureOpen();
    unchangedIdentity(identity);
    const trustedKeys = trustedSigningKeys(paired(), pins);
    const accountBindings = new Set(heldBindings().map((binding) => binding.bindingId));
    const rejected: RunnerCommandRejection[] = [];
    const deniedRepositories = new Set<string>();
    for (const envelope of response.commands) {
      const result = await store
        .transaction(function* (tx) {
          const verified = verifyRunnerCommand(envelope, {
            trustedKeys,
            runnerId: identity.runnerId,
            workspaceId: identity.workspaceId,
            now: now(),
            allowedRepositories: options.allowedRepositories,
            accountBindings,
            claimCommand,
          });
          if (
            verified.ok &&
            (verified.command.type === "helper") !== (path === "/v1/helper-commands")
          )
            throw new Error("Runner command arrived through the wrong queue.");
          if (verified.ok && envelope.credential)
            yield* receiveCredential(tx, verified.command, envelope.credential);
          if (verified.ok)
            yield* tx.exec(
              q
                .insert(pendingCommand)
                .values({ id: verified.command.id, payload: JSON.stringify(verified.command) }),
            );
          return verified;
        })
        .catch((error: unknown): RunnerCommandVerification => {
          if (!(error instanceof CredentialUnavailable)) throw error;
          return { ok: false, reason: "account_unavailable" };
        });
      if (!result.ok) rejected.push(result.reason);
      if (!result.ok && result.repository) deniedRepositories.add(result.repository);
    }
    return { commands: pendingCommands(), rejected, deniedRepositories: [...deniedRepositories] };
  }
  function pendingRetroCommands(): RunnerRetroCommand[] {
    paired();
    return q
      .select({ payload: pendingRetroCommand.payload })
      .from(pendingRetroCommand)
      .innerJoin(commandReceipt, eq(commandReceipt.id, pendingRetroCommand.id))
      .where(gt(commandReceipt.expiresAt, now()))
      .orderBy(sql`${pendingRetroCommand}.rowid`)
      .all()
      .map((row) => RunnerRetroCommandSchema.parse(JSON.parse(row.payload)));
  }
  function retroCommand(id: string): RunnerRetroCommand {
    paired();
    identifier.parse(id);
    const row = q
      .select({ payload: pendingRetroCommand.payload })
      .from(pendingRetroCommand)
      .where(eq(pendingRetroCommand.id, id))
      .get();
    if (!row) throw new Error("Runner retro command is unknown.");
    return RunnerRetroCommandSchema.parse(JSON.parse(row.payload));
  }
  async function retroTerminal(id: string, action: "result" | "released", body: unknown) {
    try {
      const response = await authenticated(retroPath(id, action), "POST", body);
      markRetroDelivered(id);
      return response;
    } catch (error) {
      if (error instanceof RunnerRequestError && error.status >= 400 && error.status < 500)
        markRetroDelivered(id);
      throw error;
    }
  }
  async function pollRetroCommands() {
    const identity = paired();
    trustedSigningKeys(identity, pins);
    await pruneRetired();
    const response = z
      .strictObject({ commands: z.array(z.unknown()).max(16) })
      .parse(await authenticated("/v1/retro-commands", "GET"));
    ensureOpen();
    unchangedIdentity(identity);
    const trustedKeys = trustedSigningKeys(paired(), pins);
    const accountBindings = new Set(heldBindings().map((binding) => binding.bindingId));
    const rejected: RunnerRetroCommandRejection[] = [];
    for (const envelope of response.commands) {
      const credential = SignedRunnerCommandSchema.safeParse(envelope).data?.credential;
      const result = await store
        .transaction(function* (tx) {
          const verified = verifyRunnerRetroCommand(envelope, {
            trustedKeys,
            runnerId: identity.runnerId,
            workspaceId: identity.workspaceId,
            now: now(),
            accountBindings,
            latestAttempt: (retroId) =>
              q
                .select({ attempt: retroAttempt.attempt })
                .from(retroAttempt)
                .where(eq(retroAttempt.retroId, retroId))
                .get()?.attempt,
            claimCommand,
          });
          if (verified.ok && credential) yield* receiveCredential(tx, verified.command, credential);
          if (verified.ok) {
            yield* tx.exec(
              q
                .insert(pendingRetroCommand)
                .values({ id: verified.command.id, payload: JSON.stringify(verified.command) }),
            );
            yield* tx.exec(
              q
                .insert(retroAttempt)
                .values({ retroId: verified.command.retroId, attempt: verified.command.attempt })
                .onConflictDoUpdate({
                  target: retroAttempt.retroId,
                  set: { attempt: sql`MAX(${retroAttempt.attempt}, excluded.attempt)` },
                }),
            );
          }
          return verified;
        })
        .catch((error: unknown): ReturnType<typeof verifyRunnerRetroCommand> => {
          if (!(error instanceof CredentialUnavailable)) throw error;
          return { ok: false, reason: "account_unavailable" };
        });
      if (!result.ok && result.reason !== "replayed" && result.reason !== "stale_attempt")
        rejected.push(result.reason);
    }
    return { commands: pendingRetroCommands(), rejected };
  }
  const retroPath = (id: string, action: string) =>
    `/v1/retro-commands/${encodeURIComponent(id)}/${action}`;
  function forgetCredentials() {
    installedAccess.clear();
    for (const row of q.select().from(agentCredential).all()) {
      options.agentCredentials?.remove(
        { accountId: row.accountId, bindingId: row.bindingId },
        row.agent as RunnerCodingAgent,
      );
      q.delete(agentCredential).where(eq(agentCredential.bindingId, row.bindingId)).run();
    }
  }
  async function forgetCommands() {
    await store.transaction(function* (tx) {
      yield* tx.exec(q.delete(pendingCommand));
      yield* tx.exec(q.delete(pendingRetroCommand));
      yield* tx.exec(q.delete(retroAttempt));
      yield* tx.exec(q.delete(commandReceipt));
    });
  }
  async function identityRefused(): Promise<boolean> {
    try {
      await send("/v1/certificate", "GET");
    } catch (error) {
      if (isIdentityRejected(error)) return true;
      journalCaught(error, "daemon.identityRefused", null, "only a 403 replaces the identity");
    }
    ensureOpen();
    return false;
  }
  const api = {
    credentialRecipient: () => paired().certificate,
    credentialSync: () => syncing ?? Promise.resolve(),
    carriesCredential: (commandId: string) =>
      options.agentCredentials !== undefined && Boolean(heldCredential(commandId)?.files),
    returnCredentials,
    restoreCredentials,
    prepareCredentials,
    status,
    identityRetryIn,
    identityReplaced() {
      if (!rejection || state?.phase !== "paired") return false;
      const stored = readState(options.root);
      return stored?.phase === "paired" && stored.certificate !== state.certificate;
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
      let previous = state?.phase === "paired" ? state : null;
      const current = previous && describeRunnerCertificate(previous.certificate).notAfter > now();
      if (current && (token === "" || !(await identityRefused()))) return status();
      const parsedName = runnerName.parse(name);
      const parsedToken = EnrollmentTokenSchema.parse(token);
      if (previous) forgetCredentials();
      if (current) {
        retireIdentity(options.root, now());
        await forgetCommands();
        previous = null;
        state = null;
      }
      if (!state) state = await prepareState(options.root, origins);
      const prepared = state;
      const response = await requestJson({
        origin: origins.controlPlaneUrl,
        path: "/api/runner-enrollments",
        method: "POST",
        body: { token: parsedToken, name: parsedName, csr: prepared.csr },
        serverCa: options.serverCa,
      });
      ensureOpen();
      if (state !== prepared)
        throw new Error("Runner enrollment changed while awaiting the response.");
      const { status: _status, ...identity } = z
        .strictObject({ status: z.literal("approved"), ...ApprovedIdentitySchema.shape })
        .parse(response);
      const enrolled = { ...common(), phase: "paired" as const, ...identity };
      validateIdentity(options.root, enrolled, now());
      trustedSigningKeys(enrolled, pins);
      if (previous && identity.runnerId === previous.runnerId)
        throw new Error("Re-enrollment requires a new runner identity.");
      if (previous) await forgetCommands();
      observedAt = 0;
      writeState(options.root, enrolled);
      state = enrolled;
      return status();
    },
    /**
     * `skills` is what this runner has installed; sending it asks Paws for the skill manifest.
     * `runtimes` is what mise installed for tasks on this runner, sent once there is any.
     * `agents` is the coding agent versions the installer manages; sending it asks Paws for the
     * versions chosen on the Runners page. `live` is the work this runner still runs; Paws renews
     * only those leases and fences acknowledged work the runner no longer reports.
     */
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
      const withSkills = reported === undefined ? body : { ...body, skills: reported };
      const withRuntimes =
        installed === undefined ? withSkills : { ...withSkills, runtimes: installed };
      // A Paws release without agents, runtimes or skills refuses the unknown field with 403.
      // Drop the newest fields one at a time so the leases still renew.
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
          protocol: memorySignIns?.() ? RUNNER_MEMORY_ACCOUNT_PROTOCOL : RUNNER_ACCOUNT_PROTOCOL,
          bindings: heldBindings(),
        }),
      });
      if (options.agentUser)
        attempts.unshift({ ...(attempts[0] as object), agentUser: options.agentUser });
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
      if (live) void syncCredentials(live);
      return response;
    },
    /** The bundle bytes as Paws sent them. The caller checks size and checksum before using them. */
    async downloadSkill(skill: RunnerSkill): Promise<Uint8Array> {
      const { name, version, sizeBytes } = RunnerSkillSchema.parse(skill);
      const identity = paired();
      const bytes = await requestBytes(
        {
          origin: origins.runnerApiUrl,
          path: `/v1/skills/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
          method: "GET",
          serverCa: options.serverCa,
          identity: { certificate: identity.certificate, key: localKey(options.root) },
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
    async uploadBundle(runId: string, chunk: RunBundleChunk, grantToken: string) {
      identifier.parse(runId);
      const body = RunBundleChunkSchema.parse(chunk);
      RunnerGrantTokenSchema.parse(grantToken);
      const receipt = RunBundleChunkReceiptSchema.parse(
        await authenticated(
          `/v1/runs/${encodeURIComponent(runId)}/bundles/chunks`,
          "POST",
          body,
          grantToken,
        ),
      );
      if (receipt.offset !== body.offset + Buffer.from(body.data, "base64").byteLength)
        throw new Error("Run bundle receipt offset is invalid.");
      return receipt;
    },
    async finishBundle(runId: string, finish: RunBundleFinish, grantToken: string) {
      identifier.parse(runId);
      const body = RunBundleFinishSchema.parse(finish);
      RunnerGrantTokenSchema.parse(grantToken);
      const receipt = RunBundleReceiptSchema.parse(
        await authenticated(
          `/v1/runs/${encodeURIComponent(runId)}/bundles/finish`,
          "POST",
          body,
          grantToken,
          // Paws reads the whole bundle back before it answers.
          BUNDLE_FINISH_TIMEOUT_MS,
        ),
      );
      const { outcome: _outcome, ...sent } = body;
      if (
        !Object.entries(sent).every(
          ([field, value]) => receipt[field as keyof typeof receipt] === value,
        )
      )
        throw new Error("Run bundle receipt is invalid.");
      return receipt;
    },
    /** One chunk of an agent session snapshot, under the run grant. */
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
    /**
     * Streams a sealed agent session snapshot of the run into `output` under the run grant,
     * without holding it in memory. Returns the size, the sha256 of the bytes received and the
     * sha256 Paws sent; the caller compares them with the signed command.
     */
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
          origin: origins.runnerApiUrl,
          path: `/v1/runs/${encodeURIComponent(runId)}/session/read`,
          method: "POST",
          body,
          runGrant: grantToken,
          serverCa: options.serverCa,
          identity: { certificate: identity.certificate, key: localKey(options.root) },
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
      if (input.type !== "run" && input.type !== "review" && input.type !== "task")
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
    async repositoryCredential(
      runId: string,
      generation: number,
      access: "read" | "write",
      grantToken: string,
      repository?: string,
    ) {
      ensureOpen();
      identifier.parse(runId);
      const body = RunnerRepositoryAccessSchema.parse({
        generation,
        access,
        ...(repository === undefined ? {} : { repository }),
      });
      RunnerGrantTokenSchema.parse(grantToken);
      const field = (path: string) => sql`json_extract(${pendingCommand.payload},${path})`;
      const stored = q
        .select({ payload: pendingCommand.payload })
        .from(pendingCommand)
        .where(
          and(
            eq(field("$.runId"), runId),
            eq(field("$.generation"), generation),
            inArray(field("$.type"), ["run", "review", "task", "checks"]),
          ),
        )
        .orderBy(desc(sql`rowid`))
        .limit(1)
        .get();
      if (!stored) throw new Error("Runner work command is unknown.");
      const command = RunnerCommandSchema.parse(JSON.parse(stored.payload));
      if (
        (command.type !== "run" &&
          command.type !== "review" &&
          command.type !== "task" &&
          command.type !== "checks") ||
        !command.repository
      )
        throw new Error("Runner work command is invalid.");
      if (access === "write" && command.type !== "run")
        throw new Error("Review commands cannot request repository write access.");
      if (
        repository !== undefined &&
        (command.type !== "run" || !command.addRepositories || access !== "read")
      )
        throw new Error("Runner work takes no added repositories.");
      const credential = (
        repository === undefined
          ? RunnerRepositoryCredentialSchema
          : RunnerRepositoryCredentialSchema.extend({
              commit: z.string().regex(/^[a-f0-9]{40}([a-f0-9]{24})?$/),
            })
      ).parse(
        await authenticated(
          `/v1/runs/${encodeURIComponent(runId)}/repository-credential`,
          "POST",
          body,
          grantToken,
        ),
      );
      const current = now();
      if (
        credential.expiresAt <= current ||
        credential.expiresAt > current + 60 * 60_000 ||
        credential.remoteUrl !==
          (repository === undefined
            ? command.repository.remoteUrl
            : `https://github.com/${repository}.git`) ||
        (access === "read" ? credential.branch !== null : credential.branch === null)
      )
        throw new Error("Runner repository credential does not match the admitted work.");
      return credential as z.infer<typeof RunnerRepositoryCredentialSchema> & { commit?: string };
    },
    async githubReadCredential(runId: string, generation: number, grantToken: string) {
      ensureOpen();
      identifier.parse(runId);
      const body = RunnerRepositoryAccessSchema.pick({ generation: true }).parse({ generation });
      RunnerGrantTokenSchema.parse(grantToken);
      const credential = RunnerGitHubReadCredentialSchema.parse(
        await authenticated(
          `/v1/runs/${encodeURIComponent(runId)}/github-read-credential`,
          "POST",
          body,
          grantToken,
        ),
      );
      if (!githubReadExpiryAllowed(credential.expiresAt, now())) throw new GitHubReadExpiryError();
      return credential;
    },
    async repositoryCommandGrant(id: string) {
      const command = repositoryCommand(id);
      const grant = RunnerGrantSchema.parse(
        await authenticated(repositoryCommandPath(command.id, "grant"), "POST", {}),
      );
      if (grant.expiresAt <= now()) throw new Error("Runner repository command grant is expired.");
      return grant;
    },
    async repositoryCommandCredential(id: string, grantToken: string) {
      const command = repositoryCommand(id);
      RunnerGrantTokenSchema.parse(grantToken);
      const credential = RunnerRepositoryCommandCredentialSchema.parse(
        await authenticated(
          repositoryCommandPath(command.id, "repository-credential"),
          "POST",
          {},
          grantToken,
        ),
      );
      const current = now();
      if (
        credential.expiresAt <= current ||
        credential.expiresAt > current + 60 * 60_000 ||
        credential.remoteUrl !== command.repository.remoteUrl ||
        credential.branch !== command.branch
      )
        throw new Error("Runner repository credential does not match the repository command.");
      return credential;
    },
    async postRepositoryCommandResult(id: string, result: RunnerRepositoryCommandResult) {
      const command = repositoryCommand(id);
      const body = RunnerRepositoryCommandResultSchema.parse(result);
      return RunnerEventReceiptSchema.parse(
        await authenticated(repositoryCommandPath(command.id, "result"), "POST", body),
      );
    },
    pollCommands: () =>
      pollCommands("/v1/commands?closeoutStopLimits=1&reviewFallback=1&testRetries=1"),
    pollHelperCommands: () => pollCommands("/v1/helper-commands"),
    pollRetroCommands,
    pendingRetroCommands,
    async acknowledgeRetroCommand(id: string) {
      const command = retroCommand(id);
      const started = now();
      const receipt = z
        .strictObject({ expiresAt: z.number().int().nonnegative() })
        .parse(await authenticated(retroPath(command.id, "ack"), "POST", {}));
      if (receipt.expiresAt !== command.expiresAt)
        throw new Error("Runner retro acknowledgement differs from the admitted command.");
      q.update(commandReceipt)
        .set({ expiresAt: started + command.executionLimit.activeMinutes * 60_000 })
        .where(eq(commandReceipt.id, id))
        .run();
      return receipt;
    },
    async retroInput(
      request: RunnerRetroInputRequest | RunnerRetroTranscriptRequest,
    ): Promise<unknown> {
      const body =
        request.kind === "transcript"
          ? RunnerRetroTranscriptRequestSchema.parse(request)
          : RunnerRetroInputRequestSchema.parse(request);
      retroCommand(body.commandId);
      return authenticated(retroPath(body.commandId, "input"), "POST", body);
    },
    async postRetroResult(result: RunnerRetroResult) {
      const body = RunnerRetroResultSchema.parse(result);
      retroCommand(body.commandId);
      return z
        .strictObject({ duplicate: z.boolean() })
        .parse(await retroTerminal(body.commandId, "result", body));
    },
    async releaseRetroCommand(id: string) {
      const command = retroCommand(id);
      return z
        .strictObject({ ok: z.literal(true) })
        .parse(await retroTerminal(command.id, "released", { reason: "teardown" }));
    },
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
    async helperRequest(
      id: string,
      request: { requestId: string; name: string; arguments: Record<string, unknown> },
    ) {
      helperCommand(id, true);
      return z
        .strictObject({ text: z.string(), isError: z.boolean().optional() })
        .parse(
          await authenticated(
            `/v1/helper-commands/${encodeURIComponent(id)}/request`,
            "POST",
            request,
            undefined,
            45_000,
          ),
        );
    },
    async helperRepositoryCredential(id: string, repository: string) {
      const command = helperCommand(id);
      if (
        (command.purpose !== "slack_reply" && command.purpose !== "consult") ||
        !command.repositories ||
        !RunnerRepositoryNameSchema.safeParse(repository).success
      )
        throw new Error("Runner helper takes no repositories.");
      const credential = RunnerRepositoryCredentialSchema.extend({
        commit: z.string().regex(/^[a-f0-9]{40}([a-f0-9]{24})?$/),
      }).parse(
        await authenticated(
          `/v1/helper-commands/${encodeURIComponent(id)}/repository-credential`,
          "POST",
          { repository },
        ),
      );
      const current = now();
      if (
        credential.expiresAt <= current ||
        credential.expiresAt > current + 60 * 60_000 ||
        credential.remoteUrl !== `https://github.com/${repository}.git` ||
        credential.branch !== null
      )
        throw new Error("Paws returned an unusable helper repository credential.");
      return credential;
    },
    async helperProbeCredential(id: string) {
      const command = helperCommand(id);
      const repository = command.purpose === "probe_write" ? command.probe?.repository : undefined;
      if (!repository) throw new Error("Runner helper takes no repository.");
      const credential = RunnerRepositoryCredentialSchema.parse(
        await authenticated(
          `/v1/helper-commands/${encodeURIComponent(id)}/repository-credential`,
          "POST",
          { repository },
        ),
      );
      const current = now();
      if (
        credential.expiresAt <= current ||
        credential.expiresAt > current + 60 * 60_000 ||
        credential.remoteUrl !== `https://github.com/${repository}.git` ||
        credential.branch !== null
      )
        throw new Error("Paws returned an unusable helper repository credential.");
      return { ...credential, repository };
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
    async renewCertificate() {
      const previous = paired();
      const identity = ApprovedIdentitySchema.parse(
        await authenticated("/v1/certificate", "POST", { csr: previous.csr }),
      );
      ensureOpen();
      unchangedIdentity(previous);
      if (identity.runnerId !== previous.runnerId || identity.workspaceId !== previous.workspaceId)
        throw new Error("Renewed certificate changes the paired identity.");
      const renewed = { ...common(), phase: "paired" as const, ...identity };
      validateIdentity(options.root, renewed, now());
      trustedSigningKeys(renewed, pins);
      writeState(options.root, renewed);
      state = renewed;
      return status();
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
  return api;
}

export type RunnerDaemon = ReturnType<typeof openRunnerDaemon>;

/** A read token whose expiry is in the past or too far ahead of the runner's clock. */
export class GitHubReadExpiryError extends Error {
  constructor() {
    super("Runner GitHub read token has an invalid expiry.");
  }
}

const GITHUB_READ_TTL_MS = 60 * 60_000;
const GITHUB_READ_CLOCK_SKEW_MS = 30_000;
const BUNDLE_FINISH_TIMEOUT_MS = 55_000;

export function githubReadExpiryAllowed(expiresAt: number, now: number): boolean {
  return expiresAt > now && expiresAt <= now + GITHUB_READ_TTL_MS + GITHUB_READ_CLOCK_SKEW_MS;
}
