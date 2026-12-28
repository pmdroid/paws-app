import { journal, journalCaught } from "../journal";
import { createHash, type KeyObject } from "node:crypto";
import { join } from "node:path";
import { chmodSync, writeSync } from "node:fs";
import { z } from "zod";
import { openDatabase, sqliteDb, type Q } from "../runner-journal";
import type { Changes } from "bun:sqlite";
import { and, desc, eq, inArray, lt, notInArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readPackageStatus, writePackageRequests } from "./packages";
import { providerCredentials } from "./provider-credentials";
import { createCommandStore } from "./commands-ddl";
import { attachCredentialStore } from "./credential-store";
import { createGitRelay, type GitRelay } from "./git-relay";
import {
  ISSUE_VM_DISKS_QUERY,
  IssueVmHostViewSchema,
  type IssueVmHostView,
  type IssueVmSleepRefusal,
} from "./issue-vm-machines";
import {
  agentCredential,
  credentialReturnHold,
  commandReceipt,
  pendingCommand,
  pendingRetroCommand,
  supersededReturn,
} from "./commands-schema";
import { describeRunnerCertificate } from "../runner-identity";
import {
  externalProvider,
  RUNNER_ACCOUNT_PROTOCOL,
  RUNNER_OPENCODE_MEMORY_PROTOCOL,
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
  fixedRunnerSignIn,
  openForRunner,
  sealForRunner,
  runnerCommandAccount,
  type RunnerAgentCredential,
  type RunnerAgentCredentialFiles,
  type RunnerAgentCredentialStore,
  type RunnerCodingAgent,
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
  SignedRunnerCommandSchema,
  StoredRunnerCommandSchema,
  verifyRunnerCommand,
  isLeasedRunnerCommand,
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
  type RunnerInstalledAgent,
  type RunnerInstalledRuntime,
  type RunnerInstalledSkill,
  type RunnerResult,
  type RunnerSkill,
  RUNNER_SKILL_BUNDLE_LIMIT,
  agentInventory,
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
export const EnrollmentTokenSchema = z
  .string()
  .min(16)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/);

class CredentialUnavailable extends Error {}

function compatibleReturn(
  held: RunnerAgentCredentialFiles,
  files: RunnerAgentCredentialFiles,
  paused: boolean,
) {
  if (fixedRunnerSignIn(files)) return false;
  const before = rotatingRunnerCredential(held);
  if (!before) return true;
  const incoming = rotatingRunnerCredential(files);
  if (!incoming) return !paused && !before.access && before.issuedAt === null;
  if (
    incoming.agent !== before.agent ||
    (before.access && !incoming.access) ||
    (before.issuedAt !== null && incoming.issuedAt === null)
  )
    return false;
  if (before.deviceAccount && incoming.deviceAccount !== before.deviceAccount) return false;
  return true;
}

function newerReturn(held: RunnerAgentCredentialFiles | null, files: RunnerAgentCredentialFiles) {
  if (!files.length || fixedRunnerSignIn(files)) return false;
  const current = held && rotatingRunnerCredential(held);
  if (current?.issuedAt == null) return true;
  const next = rotatingRunnerCredential(files);
  return (
    next?.agent === current.agent && next.issuedAt !== null && next.issuedAt > current.issuedAt
  );
}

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
  sampleHost?: () => RunnerHostStatus;
  sampleFilesystems?: () => RunnerFilesystem[];
  accountBindings?: () => RunnerAccountCapability["bindings"];
  programReady?: (program: RunnerInstalledAgent) => boolean;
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
  // Why: Question, plan and file jobs from before Paws only made code changes have no use here.
  q.delete(pendingCommand)
    .where(eq(sql`json_extract(${pendingCommand.payload},'$.type')`, "task"))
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
      // Invariant: Sign-in returns can outlive acknowledged commands and still need their receipt.
      const held = q
        .select({ commands: agentCredential.commands })
        .from(agentCredential)
        .all()
        .flatMap((row) => JSON.parse(row.commands) as string[]);
      const receipts = yield* tx.all(
        q
          .delete(commandReceipt)
          .where(
            and(
              lt(commandReceipt.expiresAt, cutoff),
              notInArray(commandReceipt.id, held),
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
      .map((row) => StoredRunnerCommandSchema.parse(JSON.parse(row.payload)))
      .filter((command) => !returnBlocked(command));
  }
  async function acknowledgeCommand(id: string): Promise<void> {
    const identity = paired();
    identifier.parse(id);
    const row = storedCommand(id);
    if (!row) throw new Error("Runner command is unknown.");
    const command = StoredRunnerCommandSchema.parse(JSON.parse(row.payload));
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
    const command = row ? StoredRunnerCommandSchema.parse(JSON.parse(row.payload)) : null;
    if (command?.type !== "helper" || (!renewing && command.expiresAt <= now()))
      throw new Error("Runner helper command is unavailable or expired.");
    return command;
  }
  function repositoryCommand(id: string): RunnerRepositoryCommand {
    paired();
    identifier.parse(id);
    const row = storedCommand(id);
    const command = row ? StoredRunnerCommandSchema.parse(JSON.parse(row.payload)) : null;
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
    const command = StoredRunnerCommandSchema.parse(JSON.parse(stored.payload));
    if (!isLeasedRunnerCommand(command)) throw new Error("Runner work command is invalid.");
    return command;
  }
  const gitRelay: GitRelay = createGitRelay({
    origin: origins.runnerApiUrl,
    ...(options.serverCa ? { serverCa: options.serverCa } : {}),
    identity: () => ({ certificate: paired().certificate, key: localKey(options.root) }),
    async grant(target) {
      // Why: Paws knows a helper by the runner's certificate, so a helper has no grant.
      if (target.kind === "helper") return null;
      if (target.kind === "repository_command")
        return (await api.repositoryCommandGrant(target.commandId)).token;
      const { runId, generation } = target;
      const commandId = workCommand(runId, generation).id;
      return (await api.issueRunGrant(runId, { commandId, generation })).token;
    },
  });
  const repositoryCommandPath = (id: string, action: string) =>
    `/v1/repository-commands/${encodeURIComponent(id)}/${action}`;
  const bundlePath = (owner: RunBundleOwner, action: string) =>
    "runId" in owner
      ? `/v1/runs/${encodeURIComponent(identifier.parse(owner.runId))}/bundles/${action}`
      : repositoryCommandPath(identifier.parse(owner.commandId), `bundles/${action}`);
  let agentImplementations = false;
  let installedPrograms: RunnerInstalledAgent[] = [];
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
  // Security: A VM can lose its memory store before the worker completes a renewal.
  const active = "in-flight";
  function heldReturn(bindingId: string, includeActive = false) {
    return q
      .select()
      .from(credentialReturnHold)
      .where(eq(credentialReturnHold.bindingId, bindingId))
      .all()
      .filter((h) => includeActive || h.executionId !== active || !heldCredential(h.id));
  }
  function returnBlocked(command: RunnerCommand, launching = false) {
    const binding = runnerCommandAccount(command)?.account.bindingId;
    if (!binding) return false;
    const row = q
      .select()
      .from(agentCredential)
      .where(eq(agentCredential.bindingId, binding))
      .get();
    if (launching && row && !heldCredential(command.id)) return true;
    return !!(row?.upload || row?.latest || heldReturn(binding).length);
  }
  function* receiveCredential(tx: Q, command: RunnerCommand, credential: RunnerAgentCredential) {
    const named = runnerCommandAccount(command);
    const files = options.agentCredentials;
    if (!named || !files || !credential.sealed) return;
    const { accountId, bindingId } = named.account;
    const where = eq(agentCredential.bindingId, bindingId);
    const stored = q.select().from(agentCredential).where(where).get();
    if (stored && stored.accountId !== accountId) throw new Error("Agent account binding changed.");
    const moved = stored !== undefined && credential.version > stored.version;
    const holds = heldReturn(bindingId).filter((hold) => hold.executionId || !stored || moved);
    if (holds.some((row) => credential.version <= Math.max(row.version, stored?.version ?? 0)))
      throw new CredentialUnavailable();
    if (holds.length || moved)
      yield* tx.exec(
        q.delete(credentialReturnHold).where(eq(credentialReturnHold.bindingId, bindingId)),
      );
    let held = moved ? undefined : stored;
    let cleanNewHome = false;
    let written: RunnerAgentCredentialFiles = [];
    try {
      const context = agentCredentialContext(command.id, accountId, credential.version);
      written = credentialFiles(openForRunner(localKey(options.root), credential.sealed, context));
      if (!written.length) throw new CredentialUnavailable();
      // Security: Rotating credentials stay sealed and would otherwise skip the file store's validation.
      files.validate?.(named.agent, written);
      if (held?.files) {
        const previous = openHeld(bindingId, held.files);
        if (
          written.length &&
          accessCredentialExpiry(written) !== null &&
          !held.upload &&
          !held.latest &&
          credential.version >= held.version &&
          agentCredentialDigest(written) !== agentCredentialDigest(previous)
        )
          held = undefined;
        else written = previous;
      }
      const rotating = options.refreshAgentCredential && rotatingRunnerCredential(written);
      // Invariant: Never acknowledge a replacement while the running command still owns the old files.
      if (!held && files.busy(named.account)) throw new CredentialUnavailable();
      cleanNewHome = !stored && files.hasHome?.(named.account) === false;
      if (rotating)
        yield* tx.exec(q.insert(supersededReturn).values({ id: command.id }).onConflictDoNothing());
      else if (options.credentialStore && rotatingRunnerCredential(written)) {
        const version = held ? held.version + (held.upload ? 1 : 0) : credential.version;
        const hold = { id: command.id, bindingId, version, executionId: active };
        yield* tx.exec(q.insert(credentialReturnHold).values(hold));
      }
      if (!held?.upload && !held?.latest)
        files.write(named.account, named.agent, rotating ? [] : written);
    } catch (error) {
      const logged = credentialFailures.get(bindingId);
      if (logged === undefined || now() - logged >= 3_600_000) {
        credentialFailures.set(bindingId, now());
        journalCaught(error, "daemon.receiveCredential", null);
      }
      // Security: An existing home can contain a pending return even without a daemon row.
      if (cleanNewHome) {
        try {
          if (!files.busy(named.account)) files.remove(named.account, named.agent);
        } catch (cleanupError) {
          journalCaught(cleanupError, "daemon.receiveCredential.cleanup", null);
        }
      }
      throw new CredentialUnavailable();
    }
    if (held) {
      const commands = JSON.stringify([...(JSON.parse(held.commands) as string[]), command.id]);
      yield* tx.exec(q.update(agentCredential).set({ commands }).where(where));
      return;
    }
    if (stored) {
      const previous = JSON.parse(stored.commands) as string[];
      // Security: A command keeps its cleanup hold, but cannot return a prior sign-in as the next version.
      if (moved)
        for (const id of previous) {
          // Why: A prior runner could prune the receipt while its account still held the command.
          claimCommand(id, now());
          yield* tx.exec(q.insert(supersededReturn).values({ id }).onConflictDoNothing());
        }
      yield* tx.exec(
        q
          .update(agentCredential)
          .set({
            version: credential.version,
            digest: agentCredentialDigest(written),
            commands: JSON.stringify([...previous, command.id]),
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
    if (ignoresReturn(commandId)) return;
    const row = heldCredential(commandId);
    const credentials = options.agentCredentials;
    if (!row?.files || !credentials || row.upload || row.latest || heldReturn(row.bindingId).length)
      return;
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
  const providers = providerCredentials(
    options.agentCredentials,
    () => localKey(options.root),
    now,
    (input) =>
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
    const command = stored && StoredRunnerCommandSchema.parse(JSON.parse(stored.payload));
    if (command?.type === "run" && externalProvider(command)) return providers.prepare(command);
    const row = heldCredential(commandId);
    const refresh = options.refreshAgentCredential;
    const credentials = options.agentCredentials;
    if (command && returnBlocked(command, true)) {
      // Invariant: A rejected launch cannot have renewed a sign-in. Its cleanup must not create a second hold.
      if (row && !heldReturn(row.bindingId).some((hold) => hold.id === commandId))
        q.insert(supersededReturn).values({ id: commandId }).onConflictDoNothing().run();
      throw new CredentialUnavailable();
    }
    if (!refresh && ignoresReturn(commandId)) throw new CredentialUnavailable();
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
      if (command && returnBlocked(command, true)) throw new CredentialUnavailable();
      if (reply.version < (installedAccess.get(bindingId)?.version ?? row.version)) return;
      const current = heldCredential(commandId);
      if (!current || current.version > reply.version || current.files !== row.files)
        throw new CredentialUnavailable();
      q.insert(supersededReturn).values({ id: commandId }).onConflictDoNothing().run();
      credentials.write({ accountId, bindingId }, row.agent as RunnerCodingAgent, ready, true);
      installedAccess.set(bindingId, { version: reply.version, expiresAt });
      return;
    }
    throw new Error("Timed out waiting for the agent sign-in refresh.");
  }
  const ignoresReturn = (id: string) =>
    q.select().from(supersededReturn).where(eq(supersededReturn.id, id)).get();
  function returnCredentials(commandId: string, executionId: string, written: Buffer | null) {
    providers.release(commandId);
    const row = heldCredential(commandId);
    if (!row) return;
    const account = { accountId: row.accountId, bindingId: row.bindingId };
    const pause = heldReturn(row.bindingId).find((h) => h.id === commandId);
    if (pause && pause.executionId !== executionId) return;
    const confirmed = db.transaction(() => {
      const result = recordReturned(row, commandId, executionId, written, !!pause);
      if (result !== true) {
        // Security: An empty execution ID keeps the pause if a reboot loses the in-memory upload.
        const pending = result === "upload" ? "" : executionId;
        const version = Math.max(pause?.version ?? 0, row.version + (row.upload ? 1 : 0));
        const set = { executionId: pending, version };
        q.insert(credentialReturnHold)
          .values({ id: commandId, bindingId: row.bindingId, ...set })
          .onConflictDoUpdate({ target: credentialReturnHold.id, set })
          .run();
        return result === "upload";
      }
      q.delete(credentialReturnHold).where(eq(credentialReturnHold.id, commandId)).run();
      return true;
    })();
    if (!confirmed) return;
    try {
      options.agentCredentials?.dropReturned?.(account, executionId);
    } catch {
      journalCaught(
        "Could not clear the credential return",
        "daemon.returnCredentials.dropReturned",
        null,
      );
    }
  }
  function recordReturned(
    row: NonNullable<ReturnType<typeof heldCredential>>,
    commandId: string,
    executionId: string,
    returned: Buffer | null,
    paused: boolean,
  ) {
    const commands = JSON.stringify(
      (JSON.parse(row.commands) as string[]).filter((id) => id !== commandId),
    );
    const where = eq(agentCredential.bindingId, row.bindingId);
    const held = row.files ? openHeld(row.bindingId, row.files) : null;
    if (
      ignoresReturn(commandId) ||
      (held && (fixedRunnerSignIn(held) || accessCredentialExpiry(held) !== null))
    ) {
      q.update(agentCredential).set({ commands }).where(where).run();
      return true;
    }
    let files: RunnerAgentCredentialFiles;
    try {
      returned =
        options.agentCredentials?.readReturned?.(
          { accountId: row.accountId, bindingId: row.bindingId },
          executionId,
        ) ?? returned;
      if (returned === null) throw new Error("credentials.json is missing");
      files = credentialFiles(
        openForRunner(
          localKey(options.root),
          returned.toString("utf8"),
          agentCredentialReturnContext(executionId),
        ),
      );
      if (!files.length && held?.length) throw new Error("Empty credential return");
      if (files.length) options.agentCredentials?.validate?.(row.agent as RunnerCodingAgent, files);
      if (!paused && options.refreshAgentCredential && accessCredentialExpiry(files) !== null) {
        q.update(agentCredential).set({ commands }).where(where).run();
        return true;
      }
      if (held && !compatibleReturn(held, files, paused)) return false;
    } catch {
      journal(
        `runner.agent_credential.not_returned binding=${row.bindingId} command=${commandId} reason=unreadable`,
      );
      return false;
    }
    const newest = row.latest ?? row.upload;
    const known = newest ? agentCredentialDigest(openHeld(row.bindingId, newest)) : row.digest;
    const digest = agentCredentialDigest(files);
    const changed = digest !== known && digest !== row.digest && newerReturn(held, files);
    const updated = changed ? sealHeld(row.bindingId, files) : null;
    q.update(agentCredential)
      .set({
        commands,
        ...(updated ? { files: updated, latest: updated } : {}),
      })
      .where(where)
      .run();
    return updated ? "upload" : true;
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
    for (const hold of q.select().from(credentialReturnHold).all()) {
      if (hold.executionId && hold.executionId !== active && heldCredential(hold.id))
        returnCredentials(hold.id, hold.executionId, null);
    }
    const running = new Set(live.map(({ runId, generation }) => `${runId}:${generation}`));
    const waiting = (id: string) => {
      const row = q.select().from(pendingCommand).where(eq(pendingCommand.id, id)).get();
      if (!row) return false;
      if (row.acknowledged !== 2) return true;
      const command = StoredRunnerCommandSchema.parse(JSON.parse(row.payload));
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
            const paused = heldReturn(bindingId);
            const commandId = (JSON.parse(row.commands) as string[]).find(
              (id) => !paused.some((hold) => hold.id === id) && waiting(id),
            );
            // Invariant: Finish the original handoff even if this restart enabled central refresh.
            const settling = paused.length || row.latest || row.upload;
            if (settling && !files.busy(account))
              files.clearSignIn?.(account, row.agent as RunnerCodingAgent);
            const legacy = (JSON.parse(row.commands) as string[]).some((id) => !ignoresReturn(id));
            const rotating =
              !settling &&
              options.refreshAgentCredential &&
              rotatingRunnerCredential(held) &&
              (!legacy || files.leased?.(account, row.agent as RunnerCodingAgent));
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
              // Invariant: A delivery can replace the binding while the current grant is in flight.
              const current = q.select().from(agentCredential).where(where).get();
              if (
                !current ||
                current.accountId !== row.accountId ||
                current.agent !== row.agent ||
                current.version !== row.version ||
                current.files !== row.files ||
                current.upload !== row.upload ||
                current.latest !== row.latest
              )
                break;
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
              // Security: This upload cannot settle a different turn, even if the VM loses its receipt.
              for (const hold of heldReturn(bindingId, true))
                if (hold.executionId && hold.version <= row.version)
                  q.update(credentialReturnHold)
                    .set({ version: row.version + 1 })
                    .where(eq(credentialReturnHold.id, hold.id))
                    .run();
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
                .where(
                  and(
                    where,
                    eq(agentCredential.version, row.version),
                    eq(agentCredential.upload, row.upload),
                  ),
                )
                .run();
              continue;
            }
            for (const hold of paused)
              if (!hold.executionId)
                q.delete(credentialReturnHold).where(eq(credentialReturnHold.id, hold.id)).run();
            if (commandId || files.busy(account) || paused.some((hold) => hold.executionId)) break;
            if (legacy && options.refreshAgentCredential && rotatingRunnerCredential(held)) break;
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
      .strictObject({ commands: z.array(SignedRunnerCommandSchema).max(16) })
      .parse(await authenticated(path, "GET"));
    ensureOpen();
    unchangedIdentity(identity);
    const trustedKeys = trustedSigningKeys(paired(), pins);
    const providerBindings = heldBindings();
    const accountBindings = new Set(
      providerBindings.filter((b) => !b.provider).map((binding) => binding.bindingId),
    );
    // Why: A program can go missing after the last heartbeat, so look again before taking a turn.
    const ready = !response.commands.length
      ? []
      : installedPrograms.filter(
          (row) => !row.target || row.status !== "current" || options.programReady?.(row) !== false,
        );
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
            providerBindings,
            installedPrograms: ready,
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
      if (result.ok && externalProvider(result.command) && envelope.credential)
        providers.receive(result.command.id, envelope.credential);
      if (!result.ok) rejected.push(result.reason);
      if (!result.ok && result.repository) deniedRepositories.add(result.repository);
    }
    return { commands: pendingCommands(), rejected, deniedRepositories: [...deniedRepositories] };
  }
  function forgetCredentials() {
    providers.forget();
    installedAccess.clear();
    q.delete(credentialReturnHold).run();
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
    gitRelay,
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
      const coding =
        agents && agentInventory(RunnerInstalledAgentsSchema.parse(agents), agentImplementations);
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
          protocol: memorySignIns?.() ? RUNNER_OPENCODE_MEMORY_PROTOCOL : RUNNER_ACCOUNT_PROTOCOL,
          bindings: heldBindings().filter(
            (b) => agentImplementations || !b.provider?.implementation,
          ),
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
          reply = await authenticated(
            coding === undefined
              ? "/v1/heartbeat"
              : "/v1/heartbeat?pluginPrograms=1&agentImplementations=1",
            "POST",
            attempt,
          );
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
      if (coding !== undefined) agentImplementations = response.agentImplementations === true;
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
      if (input.type !== "run" && input.type !== "review" && input.type !== "checks")
        throw new Error("Runner input command is invalid");
      const stored = storedCommand(input.id);
      if (
        !stored ||
        JSON.stringify(StoredRunnerCommandSchema.parse(JSON.parse(stored.payload))) !==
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
    async githubReadCredential(runId: string, generation: number, grantToken: string) {
      ensureOpen();
      identifier.parse(runId);
      const body = z
        .strictObject({ generation: z.number().int().positive() })
        .parse({ generation });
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
    async postRepositoryCommandResult(id: string, result: RunnerRepositoryCommandResult) {
      const command = repositoryCommand(id);
      const body = RunnerRepositoryCommandResultSchema.parse(result);
      return RunnerEventReceiptSchema.parse(
        await authenticated(repositoryCommandPath(command.id, "result"), "POST", body),
      );
    },
    pollCommands: () =>
      pollCommands(
        "/v1/commands?closeoutStopLimits=1&testRetries=1&providerLaunch=1&pluginPrograms=1&agentImplementations=1",
      ),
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
      providers.cancel();
      db.close();
    },
  };
  return api;
}

export type RunnerDaemon = ReturnType<typeof openRunnerDaemon>;
export type RunBundleOwner = Readonly<{ runId: string } | { commandId: string }>;

export class GitHubReadExpiryError extends Error {
  constructor() {
    super("Runner GitHub read token has an invalid expiry.");
  }
}

const GITHUB_READ_TTL_MS = 60 * 60_000;
const GITHUB_READ_CLOCK_SKEW_MS = 30_000;

export function githubReadExpiryAllowed(expiresAt: number, now: number): boolean {
  return expiresAt > now && expiresAt <= now + GITHUB_READ_TTL_MS + GITHUB_READ_CLOCK_SKEW_MS;
}
