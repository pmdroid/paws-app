import { failMemberVmStepSteps, memberVmByIdSteps, type JobLoop } from "../db";
import type { VmProvider } from "../provisioning";
import { MEMBER_VM_QUEUE } from "./store";

const MAX_FAILURE = 500;
export const MEMBER_VM_RETIRED =
  "Paws no longer sets up VMs for single members. An admin can delete this VM.";

/* Why: A setup job can still be waiting from before the update. It must end on the row, or the VM looks busy forever. */
export function registerRetiredMemberVmJob(jobs: JobLoop, now: () => number = Date.now): void {
  jobs.register(MEMBER_VM_QUEUE, async ({ payload }) => {
    const id = memberVmId(payload);
    if (id === null) return;
    await jobs.store.transaction(function* (q) {
      const row = yield* memberVmByIdSteps(q, id);
      if (row === null || row.step === "ready" || row.failure !== null) return;
      yield* failMemberVmStepSteps(q, {
        id,
        step: row.step,
        failure: MEMBER_VM_RETIRED,
        now: now(),
      });
    });
  });
}

export function providerFor(providers: readonly VmProvider[], id: string): VmProvider {
  const provider = providers.find((candidate) => candidate.id === id);
  if (provider === undefined) throw new Error(`Paws has no "${id}" provider to delete this VM.`);
  return provider;
}

export function memberVmId(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const value = (payload as { memberVmId?: unknown }).memberVmId;
  return typeof value === "string" ? value : null;
}

export function redact(text: string, secrets: readonly (string | null | undefined)[]): string {
  let value = text;
  for (const secret of secrets)
    if (secret && secret.length >= 8) value = value.replaceAll(secret, "[redacted]");
  value = value.replace(/[A-Za-z0-9_-]{32,}/g, (run) => (/[A-Z_]/.test(run) ? "[redacted]" : run));
  return value.length > MAX_FAILURE ? `${value.slice(0, MAX_FAILURE - 1)}…` : value;
}
