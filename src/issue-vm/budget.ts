import type { BootstrapClock } from "../provisioning";

export type CreateBudget = {
  check(step: string): void;
  until(ms: number): number;
  within(ms: number): number;
};

export class IssueVmCreateDeadlineError extends Error {
  constructor(name: string, step: string) {
    super(`${name}: the create deadline passed before ${step}`);
    this.name = "IssueVmCreateDeadlineError";
  }
}

export function createBudget(
  clock: Pick<BootstrapClock, "now">,
  name: string,
  { signal, budgetMs }: { signal?: AbortSignal | undefined; budgetMs?: number | undefined },
): CreateBudget {
  const deadline = clock.now() + (budgetMs ?? Number.POSITIVE_INFINITY);
  return {
    check(step) {
      signal?.throwIfAborted();
      if (clock.now() >= deadline) throw new IssueVmCreateDeadlineError(name, step);
    },
    until: (ms) => Math.min(clock.now() + ms, deadline),
    within: (ms) => Math.max(1_000, Math.min(ms, deadline - clock.now())),
  };
}
