import { deliverImprovements, IMPROVEMENT_DELIVERY_LIMITS } from "./delivery";
import type { ImprovementDeliveryLinear } from "./delivery";
import { IMPROVEMENT_OUTCOME_LIMITS, syncImprovementOutcomes } from "./outcomes";
import type { IssueReader } from "./outcomes";

export const IMPROVEMENT_JOB = {
  delivery: "improvements.delivery",
  outcomes: "improvements.outcomes.sync",
} as const;

export type ImprovementJob = {
  queue: string;
  everyMs: number;
  atStartup: true;
  run: (signal: AbortSignal) => Promise<void>;
};

export function improvementJobs(options: {
  store: Parameters<typeof deliverImprovements>[0]["store"];
  owner: string;
  linearFor: (workspaceId: string) => Promise<(ImprovementDeliveryLinear & IssueReader) | null>;
  sourceUrl: (improvementId: string) => string;
  now?: () => number;
  signal?: AbortSignal;
}): ImprovementJob[] {
  const signalFor = (signal: AbortSignal) =>
    options.signal ? AbortSignal.any([signal, options.signal]) : signal;
  return [
    {
      queue: IMPROVEMENT_JOB.delivery,
      everyMs: IMPROVEMENT_DELIVERY_LIMITS.intervalMs,
      atStartup: true,
      run: (signal) =>
        deliverImprovements({
          store: options.store,
          owner: options.owner,
          linearFor: options.linearFor,
          sourceUrl: options.sourceUrl,
          ...(options.now ? { now: options.now } : {}),
          signal: signalFor(signal),
        }),
    },
    {
      queue: IMPROVEMENT_JOB.outcomes,
      everyMs: IMPROVEMENT_OUTCOME_LIMITS.syncIntervalMs,
      atStartup: true,
      run: (signal) =>
        syncImprovementOutcomes({
          store: options.store,
          linearFor: options.linearFor,
          ...(options.now ? { now: options.now } : {}),
          signal: signalFor(signal),
        }),
    },
  ];
}
