import { checkMemberVmSize } from "../config";
import { journalCaught } from "../journal";
import {
  advanceMemberVmStepSteps,
  failMemberVmStepSteps,
  memberVmByIdSteps,
  parkLeasedJobSteps,
  readyMemberVmIdsSteps,
  recordMemberVmEnrollmentSteps,
  restoreMemberVmCreateRequestSteps,
  runnerIdentitySteps,
  updateMemberVmStepSteps,
  type Db,
  type Job,
  type JobContext,
  type JobLoop,
  type MemberVmStepFields,
} from "../db";
import {
  isBootstrapError,
  isProvisioningError,
  type ExeDevBootstrap,
  type ExeDevVmSize,
  type ProvisioningErrorCode,
  type VmProvider,
  type VmProviderId,
} from "../provisioning";
import { recordTailnetJoin } from "../vm-provider-checks";
import { workspaceTokenHash } from "../workspace";
import {
  freeVmNameSteps,
  MEMBER_VM_CLOSE_INBOUND_QUEUE,
  MEMBER_VM_QUEUE,
  type MemberRef,
  type MemberVm,
} from "./store";

export type MintEnrollment = (
  member: MemberRef,
  input: { name: string },
) => { token: string; expiresAt: number } | Promise<{ token: string; expiresAt: number }>;

type Secrets = readonly (string | null | undefined | Promise<string | null>)[];

export type MemberVmProvisioning = {
  provider: VmProvider;
  bootstrap: ExeDevBootstrap;
  mintEnrollment: MintEnrollment;
  size?: ExeDevVmSize;
  requireInboundBeforeBootstrap?: boolean;
};

export type MemberVmJobOptions = (
  | MemberVmProvisioning
  | {
      provision: (provider: VmProviderId) => MemberVmProvisioning | Promise<MemberVmProvisioning>;
    }
) & {
  secrets?: () => Secrets | Promise<Secrets>;
  now?: () => number;
  pollMs?: number;
};

export const MEMBER_VM_POLL_MS = 5_000;
export const MEMBER_VM_INSTALL_TIMEOUT_MS = 30 * 60_000;
export const MEMBER_VM_HEALTH_TIMEOUT_MS = 10 * 60_000;
export const MEMBER_VM_START_TIMEOUT_MS = 10 * 60_000;
const TOKEN_MARGIN_MS = 60_000;
const MAX_FAILURE = 500;
const REJECTED: ReadonlySet<ProvisioningErrorCode> = new Set([
  "invalid_name",
  "invalid_command",
  "no_token",
  "unauthorized",
  "conflict",
  "name_unavailable",
  "missing",
  "rate_limited",
]);

type Outcome = { next: "advance" | "poll" | "done" };

export function registerMemberVmJob(jobs: JobLoop, options: MemberVmJobOptions): void {
  const handler = createMemberVmHandler(jobs.store, options);
  jobs.register(MEMBER_VM_QUEUE, handler);
  jobs.register(MEMBER_VM_CLOSE_INBOUND_QUEUE, async (job, context) => {
    for (const id of await jobs.store.run((q) => readyMemberVmIdsSteps(q, "boat"))) {
      if (!(await context.isCurrent())) return;
      await handler({ ...job, payload: { memberVmId: id } }, context);
    }
  });
}

export function createMemberVmHandler(store: Db, options: MemberVmJobOptions) {
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? MEMBER_VM_POLL_MS;

  return async (job: Job, context: JobContext): Promise<void> => {
    const id = memberVmId(job.payload);
    const row = id === null ? null : await store.run((q) => memberVmByIdSteps(q, id));
    if (row === null || row.failure !== null || row.deleteStep !== null) return;
    if (row.step === "ready" && row.provider !== "boat") return;
    const minted: string[] = [];
    let outcome: Outcome;
    try {
      const provisioning = "provision" in options ? await options.provision(row.provider) : options;
      outcome = await runStep(store, row, provisioning, now, (token) => minted.push(token));
    } catch (error) {
      if (error instanceof StepMoved || !(await context.isCurrent())) return;
      const secrets = await Promise.resolve()
        .then(() => options.secrets?.())
        .then((list) => Promise.all(list ?? []))
        .catch((caughtError1) => {
          journalCaught(caughtError1, "job.createMemberVmHandler.then", null);
          return [];
        });
      const text = redact(errorText(error), [...minted, ...secrets]);
      journalCaught(text, "member-vm.provision");
      const at = now();
      await store.run((q) =>
        failMemberVmStepSteps(q, { id: row.id, step: row.step, failure: text, now: at }),
      );
      return;
    }
    if (outcome.next === "done" || !(await context.isCurrent())) return;
    if ((await store.run((q) => memberVmByIdSteps(q, row.id)))?.deleteStep != null) return;
    const at = now();
    await store.run((q) =>
      parkLeasedJobSteps(q, job, {
        runAt: outcome.next === "advance" ? at : at + pollMs,
        payload: job.payload,
        attempts: job.attempts - 1,
        now: at,
      }),
    );
  };
}

async function runStep(
  store: Db,
  row: MemberVm,
  options: MemberVmProvisioning,
  now: () => number,
  minted: (token: string) => void,
): Promise<Outcome> {
  const { provider, bootstrap } = options;
  if (provider.id !== row.provider) throw unsupportedProvider(row.provider);
  const vm = row.vmName;
  const member = { workspaceId: row.workspaceId, userId: row.userId };
  const mint = async () => {
    const enrollment = await options.mintEnrollment(member, { name: vm });
    minted(enrollment.token);
    await store.run((q) =>
      recordMemberVmEnrollmentSteps(q, {
        tokenHash: workspaceTokenHash(enrollment.token),
        memberVmId: row.id,
        now: now(),
      }),
    );
    return enrollment;
  };

  switch (row.step) {
    case "create": {
      if (row.providerVmId === null) {
        const size = row.pool === null ? options.size : { ...options.size, pool: row.pool };
        checkMemberVmSize(row.provider, size ?? {});
        const asked = row.createRequestedAt;
        await update(store, row, { createRequestedAt: asked ?? now() }, now());
        let providerVmId = vm;
        try {
          const created = await provider.createVm(vm, size, { key: row.id });
          providerVmId = created.id;
        } catch (error) {
          const conflict = isProvisioningError(error) && error.code === "conflict";
          const ours = conflict && asked !== null && provider.id === "exe-dev";
          if (ours) journalCaught(error, "member-vm.createVm", null, "resuming our create request");
          /* Why: exe.dev names are global, so another account may hold this one. Nothing was
           * created under it for us, so the row takes the next name and asks again.
           */
          if (asked === null && isProvisioningError(error) && error.code === "name_unavailable") {
            journalCaught(error, "member-vm.createVm", null, "trying the next VM name");
            const vmName = await store.run((q) => freeVmNameSteps(q, member, vm));
            await update(store, row, { vmName, createRequestedAt: null }, now());
            return { next: "advance" };
          }
          if (!ours) {
            if (rejected(error))
              await store.run((q) => restoreMemberVmCreateRequestSteps(q, row.id, asked));
            if (conflict && provider.id === "exe-dev")
              throw new Error(
                `exe.dev already has a VM named ${vm} that Paws did not create (conflict).`,
                { cause: error },
              );
            throw error;
          }
        }
        await update(store, row, { providerVmId }, now());
      }
      const listed = await provider.getVm(vm);
      if (listed.state === "running") {
        await advance(store, row, "install", now());
        return { next: "advance" };
      }
      if (now() - row.stepStartedAt >= MEMBER_VM_START_TIMEOUT_MS)
        throw new Error(`${vm}: the VM did not start within ten minutes.`);
      return { next: "poll" };
    }

    case "install": {
      if (row.installStartedAt === null) {
        if (options.requireInboundBeforeBootstrap) {
          if (provider.closeInbound === undefined)
            throw new Error(`${vm}: the provider cannot close inbound access.`);
          await provider.closeInbound(vm);
        }
        const enrollment = await mint();
        const started = await bootstrap.startInstall(vm, enrollment.token);
        await update(
          store,
          row,
          {
            installStartedAt: now(),
            ...(started === "started" ? { tokenExpiresAt: enrollment.expiresAt } : {}),
          },
          now(),
        );
        if (started === "succeeded") {
          await advance(store, row, "enroll", now());
          return { next: "advance" };
        }
        return { next: "poll" };
      }
      const status = await bootstrap.installStatus(vm);
      if (status === "succeeded") {
        await advance(store, row, "enroll", now());
        return { next: "advance" };
      }
      if (status === "failed") throw new Error(`${vm}: the runner install failed.`);
      if (now() - row.stepStartedAt >= MEMBER_VM_INSTALL_TIMEOUT_MS)
        throw new Error(`${vm}: the runner install did not finish within 30 minutes.`);
      return { next: "poll" };
    }

    case "enroll": {
      /* Why: The runner enrolls with this Paws, so a Paws reachable only on Tailscale needs the
       * VM on its tailnet first. Without an auth key this is a no-op; on a joined VM only a reach
       * check.
       */
      await joinTailnet(store, bootstrap, vm, now);
      let tokenExpiresAt = row.tokenExpiresAt;
      for (let attempt = 0; ; attempt++) {
        if (tokenExpiresAt === null || tokenExpiresAt - TOKEN_MARGIN_MS <= now()) {
          const enrollment = await mint();
          await bootstrap.stageToken(vm, enrollment.token);
          await update(store, row, { tokenExpiresAt: enrollment.expiresAt }, now());
        }
        await update(store, row, { tokenExpiresAt: null }, now());
        tokenExpiresAt = null;
        const enrolled = await bootstrap.enroll(vm);
        const runner = await store.run((q) => runnerIdentitySteps(q, enrolled.runnerId));
        if (
          runner === null ||
          enrolled.workspaceId !== row.workspaceId ||
          runner.workspaceId !== row.workspaceId ||
          runner.ownerId !== row.userId
        )
          throw new Error(`${vm}: enrollment returned a runner this member does not own.`);
        if (runner.status === "revoked" || runner.revokedAt !== null) {
          if (attempt > 0)
            throw new Error(`${vm}: the VM kept the identity of a removed runner after a reset.`);
          await bootstrap.resetIdentity(vm);
          continue;
        }
        await update(store, row, { runnerId: enrolled.runnerId }, now());
        await bootstrap.startRunner(vm);
        await advance(store, row, "health", now());
        return { next: "advance" };
      }
    }

    case "health": {
      const runnerId = row.runnerId;
      const runner =
        runnerId === null ? null : await store.run((q) => runnerIdentitySteps(q, runnerId));
      if (runner === null || runner.status === "revoked")
        throw new Error(`${vm}: the runner was removed before its first heartbeat.`);
      if (runner.lastSeenAt !== null) {
        await provider.closeInbound?.(vm);
        await advance(store, row, "ready", now());
        return { next: "done" };
      }
      if (now() - row.stepStartedAt >= MEMBER_VM_HEALTH_TIMEOUT_MS)
        throw new Error(`${vm}: the runner sent no heartbeat within ten minutes.`);
      return { next: "poll" };
    }

    case "ready":
      if (provider.closeInbound === undefined)
        throw new Error(`${vm}: the provider cannot close inbound access.`);
      await provider.closeInbound(vm);
      return { next: "done" };
  }
}

async function update(
  store: Db,
  row: MemberVm,
  fields: MemberVmStepFields,
  at: number,
): Promise<void> {
  if (Object.keys(fields).length === 0) return;
  const changed = await store.run((q) =>
    updateMemberVmStepSteps(q, { id: row.id, step: row.step, fields, now: at }),
  );
  if (changed !== 1) throw new StepMoved();
}

async function advance(
  store: Db,
  row: MemberVm,
  step: Exclude<MemberVm["step"], "create">,
  at: number,
): Promise<void> {
  await store.transaction(function* (q) {
    const changed = yield* advanceMemberVmStepSteps(q, {
      id: row.id,
      from: row.step,
      to: step,
      now: at,
    });
    if (changed !== 1) throw new StepMoved();
  });
}

class StepMoved extends Error {
  constructor() {
    super("The member VM moved on while this step ran.");
  }
}

export function unsupportedProvider(id: string): Error {
  return new Error(`Create VM does not support the provider "${id}" yet.`);
}

export function providerFor(providers: readonly VmProvider[], id: string): VmProvider {
  const provider = providers.find((candidate) => candidate.id === id);
  if (provider === undefined) throw unsupportedProvider(id);
  return provider;
}

function rejected(error: unknown): boolean {
  if (!isProvisioningError(error)) return false;
  if (REJECTED.has(error.code)) return true;
  return error.status !== null && error.status >= 400 && error.status < 500;
}

function memberVmId(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const value = (payload as { memberVmId?: unknown }).memberVmId;
  return typeof value === "string" ? value : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function redact(text: string, secrets: readonly (string | null | undefined)[]): string {
  let value = text;
  for (const secret of secrets)
    if (secret && secret.length >= 8) value = value.replaceAll(secret, "[redacted]");
  value = value.replace(/[A-Za-z0-9_-]{32,}/g, (run) => (/[A-Z_]/.test(run) ? "[redacted]" : run));
  return value.length > MAX_FAILURE ? `${value.slice(0, MAX_FAILURE - 1)}…` : value;
}

async function joinTailnet(
  store: Db,
  bootstrap: ExeDevBootstrap,
  vm: string,
  now: () => number,
): Promise<void> {
  let joined: Awaited<ReturnType<ExeDevBootstrap["joinTailnet"]>>;
  try {
    joined = await bootstrap.joinTailnet(vm);
  } catch (error) {
    if (isBootstrapError(error) && error.join !== undefined)
      await recordTailnetJoin(store, { vm, outcome: error.join, at: now() });
    throw error;
  }
  if (joined === "joined") await recordTailnetJoin(store, { vm, outcome: "joined", at: now() });
}
