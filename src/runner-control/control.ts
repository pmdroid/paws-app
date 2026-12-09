import { eq } from "drizzle-orm";
import {
  certificateRunnerRevokedSteps,
  expiredRunnerCertificatesSteps,
  workspaceMemberUsable,
  agentCatalogSummarySteps,
  auditWorkspaceAccessSteps,
  createRunnerEnrollmentSteps,
  emitJobReady,
  enrollRunnerSteps,
  findRunnerEnrollmentSteps,
  getRunnerSteps,
  bindingAccountHealthSteps,
  listAgentBindingsSteps,
  listRunnerOverviewSteps,
  runSessionKeysSteps,
  pinnedRunnerBacklogsSteps,
  renewRunnerCertificateSteps,
  requestAllRunnerAgentUpdatesSteps,
  requestRunnerAgentUpdateSteps,
  isCurrentRunnerCertificateSteps,
  runnerForCertificateSteps,
  type Db,
  type Q,
  type Steps,
  setRunnerAdminRepositoriesSteps,
  setRunnerConcurrencySteps,
  updateRunnerStatusSteps,
  workspaceMemberSteps,
  type RunnerEnrollmentKind,
  type RunnerRecord,
  type VmHostSettings,
} from "../db";
import { parseVmHostSettings } from "../vm-hosts";
import {
  isWorkspaceAdmin,
  workspaceId,
  workspaceSecret,
  workspaceTokenHash,
  type WorkspacePrincipal,
} from "../workspace";
import { journalCaught } from "../journal";
import { realpathSync } from "node:fs";
import { agentCatalogPackagesSteps } from "../agent-catalog";
import type { RunnerAuthority, RunnerPeer } from "../runner-identity";
import { releaseVersionFromPath, RUNNER_CODING_AGENTS } from "../runner-protocol";
import { bindingReadinessSteps, type BindingUnavailableReason } from "../runner-placement";

type AgentSignIn = { agent: (typeof RUNNER_CODING_AGENTS)[number] } & (
  | { state: "signed-in" | "needs-sign-in" }
  | { state: "limit"; resetsAt: number | null }
  | { state: "unavailable"; reason: BindingUnavailableReason }
);

export function createRunnerControl(options: {
  store: Db;
  authority: RunnerAuthority;
  disconnect(fingerprint: string): void;
  now?: () => number;
  refreshableSteps?: (q: Q, accountId: string) => Steps<boolean>;
  /** Installed Paws release, or null for a source checkout. Read from the release path by default. */
  serverVersion?: string | null;
}) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const serverVersion =
    options.serverVersion === undefined ? installedVersion() : options.serverVersion;
  function* adminSteps(q: Q, principal: WorkspacePrincipal) {
    const member = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
    if (!workspaceMemberUsable(member) || !isWorkspaceAdmin(member.role))
      throw new Error("Workspace administrator access is required.");
  }
  function* enrollingMemberSteps(q: Q, workspace: string, userId: string) {
    const member = yield* workspaceMemberSteps(q, workspace, userId);
    if (!workspaceMemberUsable(member))
      throw new Error("Active workspace membership is required to own a runner.");
    return member;
  }
  async function authorized(peer: RunnerPeer, at = now()): Promise<RunnerRecord> {
    const runner = await store.run((q) => runnerForCertificateSteps(q, peer.fingerprint, at));
    if (!runner) throw new Error("Runner identity is revoked or expired.");
    return runner;
  }
  return {
    async createEnrollment(
      principal: WorkspacePrincipal,
      input: {
        name: string;
        adminRepositories?: readonly string[];
        kind?: RunnerEnrollmentKind;
        vmHost?: unknown;
        ownerUserId?: string;
        addedByAdmin?: boolean;
      },
    ) {
      const name = runnerName(input.name);
      const at = now();
      const id = workspaceId(at);
      const token = workspaceSecret();
      const expiresAt = at + 10 * 60_000;
      const kind = input.kind ?? "personal";
      const denied = await store.transaction(function* (q) {
        const member = yield* enrollingMemberSteps(q, principal.workspaceId, principal.userId);
        if ((input.addedByAdmin || kind === "vm_host") && !isWorkspaceAdmin(member.role)) {
          yield* auditWorkspaceAccessSteps(q, {
            workspaceId: principal.workspaceId,
            userId: principal.userId,
            action: "runner.enrollment_denied",
            subject: kind,
            now: at,
          });
          return true;
        }
        const ownerUserId =
          kind === "personal" && input.addedByAdmin
            ? (input.ownerUserId ?? principal.userId)
            : principal.userId;
        if (
          !ownerUserId ||
          !workspaceMemberUsable(yield* workspaceMemberSteps(q, principal.workspaceId, ownerUserId))
        )
          throw new RunnerEnrollmentInvalid("An active workspace member ownerUserId is required.");
        let vmHostSettings: VmHostSettings | undefined;
        if (kind === "vm_host")
          try {
            vmHostSettings = parseVmHostSettings(input.vmHost ?? {});
          } catch (error) {
            throw new RunnerEnrollmentInvalid(
              error instanceof Error ? error.message : "Invalid VM host settings",
            );
          }
        yield* createRunnerEnrollmentSteps(q, {
          id,
          tokenHash: workspaceTokenHash(token),
          workspaceId: principal.workspaceId,
          userId: ownerUserId,
          name,
          expiresAt,
          now: at,
          ...(input.adminRepositories ? { adminRepositories: input.adminRepositories } : {}),
          ...(vmHostSettings ? { kind, vmHostSettings } : {}),
        });
        yield* auditWorkspaceAccessSteps(q, {
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          action: "runner.enrollment_created",
          subject: `${id} admin:${principal.userId} owner:${ownerUserId}`,
          now: at,
        });
        return false;
      });
      if (denied) throw new VmHostEnrollmentForbidden();
      return { token, expiresAt, name };
    },
    /**
     * The host's one round trip: a valid unused token, a name and a CSR give a certificate for a
     * new runner owned by the token's member. Anything else throws and writes nothing.
     */
    async enroll(input: { token: string; name: string; csr: string }) {
      const name = runnerName(input.name);
      const tokenHash = workspaceTokenHash(input.token);
      if (!(await store.run((q) => findRunnerEnrollmentSteps(q, tokenHash, now()))))
        throw new RunnerEnrollmentDenied();
      const certificate = await options.authority.issue(input.csr, undefined, now());
      const at = now();
      const runnerId = workspaceId(at);
      let enrollment;
      try {
        enrollment = await store.transaction((q) =>
          enrollRunnerSteps(q, { tokenHash, runnerId, name, certificate, now: at }),
        );
      } catch {
        throw new RunnerEnrollmentDenied();
      }
      return {
        status: "approved" as const,
        runnerId,
        workspaceId: enrollment.workspaceId,
        certificate: certificate.pem,
        authority: options.authority.certificate,
      };
    },
    async expireConnections() {
      const at = now();
      for (const fingerprint of await store.run((q) => expiredRunnerCertificatesSteps(q, at)))
        options.disconnect(fingerprint);
    },
    authenticate(peer: RunnerPeer) {
      return authorized(peer);
    },
    revoked(peer: RunnerPeer): Promise<boolean> {
      return store.run((q) => certificateRunnerRevokedSteps(q, peer.fingerprint));
    },
    async list(principal: WorkspacePrincipal, sessionIds: readonly string[]) {
      if (
        !workspaceMemberUsable(
          await store.run((q) => workspaceMemberSteps(q, principal.workspaceId, principal.userId)),
        )
      )
        throw new Error("Workspace membership is required.");
      const scope = new Set(sessionIds);
      const at = now();
      const runners = await store.run(function* (q) {
        const overview = yield* listRunnerOverviewSteps(q, principal.workspaceId, at);
        const bindings = yield* listAgentBindingsSteps(q, principal.workspaceId);
        const byRunner = Map.groupBy(bindings, (binding) => binding.runnerId);
        const rows = [];
        for (const runner of overview) {
          const agents: AgentSignIn[] = RUNNER_CODING_AGENTS.map((agent) => ({
            agent,
            state: "needs-sign-in",
          }));
          for (const binding of byRunner.get(runner.id) ?? []) {
            const index = RUNNER_CODING_AGENTS.indexOf(binding.agent);
            const previous = agents[index];
            if (binding.removedAt !== null || !previous || previous.state === "signed-in") continue;
            const readiness = yield* bindingReadinessSteps(q, {
              bindingId: binding.id,
              now: at,
              runnerCapacity: false,
              refreshable: options.refreshableSteps
                ? yield* options.refreshableSteps(q, binding.accountId)
                : true,
            });
            const agent = binding.agent;
            if (readiness.ready) agents[index] = { agent, state: "signed-in" };
            else if (readiness.reason === "busy")
              agents[index] = { agent, state: "unavailable", reason: readiness.reason };
            else if (previous.state !== "needs-sign-in") continue;
            else if (readiness.reason === "exhausted") {
              const resetsAt =
                (yield* bindingAccountHealthSteps(q, binding.id)).find(
                  (row) => row.state === "exhausted",
                )?.resetsAt ?? null;
              agents[index] = { agent, state: "limit", resetsAt };
            } else if (readiness.reason !== "auth-required")
              agents[index] = { agent, state: "unavailable", reason: readiness.reason };
          }
          rows.push({ ...runner, agents });
        }
        return rows;
      });
      const runIds = runners.flatMap((runner) => runner.running.map((session) => session.runId));
      const visibleRuns = new Set(
        (await store.run((q) => runSessionKeysSteps(q, runIds)))
          .filter((row) => typeof row.sessionKey === "string" && scope.has(row.sessionKey))
          .map((row) => row.runId),
      );
      const pinned = new Map(
        (await store.run(pinnedRunnerBacklogsSteps)).map((backlog) => [
          backlog.runnerId,
          backlog.pinned,
        ]),
      );
      const listed = [];
      for (const runner of runners) {
        const running = runner.running.filter((session) => visibleRuns.has(session.runId));
        listed.push({ ...runner, running, pinned: pinned.get(runner.id) ?? 0 });
      }
      return listed;
    },
    serverVersion() {
      return serverVersion;
    },
    /** The coding agent versions Paws offers, and the ones it refused. */
    agentVersions() {
      return store.run(agentCatalogSummarySteps);
    },
    async setStatus(
      principal: WorkspacePrincipal,
      runnerId: string,
      status: RunnerRecord["status"],
    ) {
      const fingerprints = await store.transaction(function* (q) {
        const at = now();
        const runner = yield* getRunnerSteps(q, runnerId);
        if (
          runner?.workspaceId === principal.workspaceId &&
          runner.ownerUserId === principal.userId &&
          (status === "active" || status === "paused")
        )
          yield* enrollingMemberSteps(q, principal.workspaceId, principal.userId);
        else yield* adminSteps(q, principal);
        return yield* updateRunnerStatusSteps(q, {
          runnerId,
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          status,
          now: at,
        });
      });
      if (status === "active") emitJobReady(store);
      for (const fingerprint of fingerprints) options.disconnect(fingerprint);
    },
    /** Send `version` of `agent` to the runner. Only an eligible catalog version is accepted. */
    async updateAgent(
      principal: WorkspacePrincipal,
      runnerId: string,
      agent: string,
      version: string,
    ) {
      await store.transaction(function* (q) {
        yield* adminSteps(q, principal);
        const at = now();
        yield* requestRunnerAgentUpdateSteps(q, {
          runnerId,
          agent,
          version,
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          now: at,
          id: workspaceId(at),
          catalogPackages: agentCatalogPackagesSteps,
        });
      });
    },
    /** Send each runner the newest eligible version of every agent it is behind on. */
    updateAllAgents(principal: WorkspacePrincipal) {
      return store.transaction(function* (q) {
        yield* adminSteps(q, principal);
        const at = now();
        return yield* requestAllRunnerAgentUpdatesSteps(q, {
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          now: at,
          id: () => workspaceId(at),
          catalogPackages: agentCatalogPackagesSteps,
        });
      });
    },
    async setConcurrency(principal: WorkspacePrincipal, runnerId: string, concurrency: number) {
      await store.transaction(function* (q) {
        yield* adminSteps(q, principal);
        yield* setRunnerConcurrencySteps(q, {
          runnerId,
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          concurrency,
          now: now(),
        });
      });
    },
    async setRepositories(
      principal: WorkspacePrincipal,
      runnerId: string,
      repositories: readonly string[] | null,
    ) {
      const enqueued = await store.transaction(function* (q) {
        yield* adminSteps(q, principal);
        return yield* setRunnerAdminRepositoriesSteps(q, {
          runnerId,
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          repositories,
          now: now(),
        });
      });
      if (enqueued) emitJobReady(store);
    },
    async renew(peer: RunnerPeer, csr: string) {
      if (!(await store.run((q) => runnerForCertificateSteps(q, peer.fingerprint, now()))))
        throw new Error("Runner identity is revoked or expired.");
      if (!(await store.run((q) => isCurrentRunnerCertificateSteps(q, peer.fingerprint))))
        throw new Error("Runner certificate has been superseded.");
      const certificate = await options.authority.issue(csr, undefined, now());
      const runner = await store.transaction(function* (q) {
        // SQLite's immediate transaction already serializes writers. Postgres needs a
        // row lock before checking which certificate is current so a waiting renewal
        // observes the successor committed by the first transaction.
        yield* q.one(
          q.orm
            .select({ fingerprint: q.t.runnerCertificate.fingerprint })
            .from(q.t.runnerCertificate)
            .where(eq(q.t.runnerCertificate.fingerprint, peer.fingerprint))
            .for("update"),
        );
        if (!(yield* runnerForCertificateSteps(q, peer.fingerprint, now())))
          throw new Error("Runner identity is revoked or expired.");
        return yield* renewRunnerCertificateSteps(q, {
          previousFingerprint: peer.fingerprint,
          certificate,
          now: now(),
        });
      });
      return {
        runnerId: runner.id,
        workspaceId: runner.workspaceId,
        certificate: certificate.pem,
        authority: options.authority.certificate,
      };
    },
  };
}

export type RunnerControl = ReturnType<typeof createRunnerControl>;

/** A used, expired or unknown enrollment token, or one whose member may no longer own a runner. */
export class VmHostEnrollmentForbidden extends Error {
  constructor() {
    super("Only workspace admins add runners");
  }
}

export class RunnerEnrollmentInvalid extends Error {}

export class RunnerEnrollmentDenied extends Error {
  constructor() {
    super("Runner enrollment is invalid or expired.");
  }
}

function runnerName(name: string): string {
  if (
    name.trim().length < 1 ||
    name.length > 80 ||
    Array.from(name).some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    throw new Error("Runner name must contain between 1 and 80 printable characters.");
  return name.trim();
}

function installedVersion() {
  try {
    return releaseVersionFromPath(realpathSync(import.meta.dir));
  } catch (caughtError1) {
    journalCaught(caughtError1, "pairing.installedVersion.releaseVersionFromPath", null);
    return null;
  }
}
