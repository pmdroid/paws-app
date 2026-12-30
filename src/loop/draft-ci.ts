import { logTail } from "../core";
import { DraftCiTimeout, DraftConflict, ciPattern, type CiResult } from "../closeout-spec";
import type { ChangeRef, CodeHost, HostCall, HostCheck } from "../plugins";
import { CI_RECHECK_WAIT_MS, type CiMapping } from "./ci-recheck";

export function draftResult(mapping: CiMapping, checks: readonly HostCheck[]): CiResult | null {
  const pattern = ciPattern(mapping.ci);
  const jobs = checks.filter(
    (job) =>
      job.name !== "Paws" &&
      (!job.workflowEvent ||
        job.workflowEvent === "pull_request" ||
        job.workflowEvent === "pull_request_target") &&
      pattern.test(job.name),
  );
  if (
    !jobs.length ||
    jobs.some((job) => job.cancelled || (job.state !== "passed" && job.state !== "failed"))
  )
    return null;
  return {
    id: mapping.id,
    run: jobs.find((job) => job.url)?.url ?? null,
    checks: jobs.map((job) => ({
      name: job.name,
      url: job.url,
      conclusion: job.state === "passed" ? "success" : "failure",
    })),
  };
}

export async function waitForDraft(input: {
  host: CodeHost;
  change: ChangeRef;
  head: string;
  mappings: CiMapping[];
  call: HostCall;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  assertCurrent: () => Promise<void>;
  maxWaitMs?: number;
  pollMs?: number;
}) {
  const end = input.now() + (input.maxWaitMs ?? CI_RECHECK_WAIT_MS);
  for (;;) {
    await input.assertCurrent();
    const read = await input.host.state(input.change, input.head, input.call);
    const state =
      read.outcome === "ready" && read.state.change.head.commit === input.head ? read.state : null;
    if (state?.merges.known && state.merges.value === "conflict") throw new DraftConflict();
    const jobs =
      state?.checks.known &&
      state.change.state === "open" &&
      state.missingRuns.known &&
      !state.missingRuns.value.length
        ? state.checks.value
        : [];
    const results = new Map<string, CiResult>();
    for (const mapping of input.mappings) {
      const result = draftResult(mapping, jobs);
      if (result) results.set(mapping.id, result);
    }
    if (results.size === input.mappings.length) {
      for (const job of jobs) {
        if (
          job.state !== "failed" ||
          !job.run ||
          ![...results.values()].some((result) =>
            result.checks.some((check) => check.name === job.name),
          )
        )
          continue;
        const log = await input.host.checkLogs?.(input.change.repository, job.run, input.call);
        if (log?.state === "ready")
          for (const result of results.values()) {
            if (result.checks.some((check) => check.name === job.name))
              result.log = logTail(log.value).slice(-4096);
          }
      }
      return results;
    }
    const left = end - input.now();
    if (left <= 0)
      throw new DraftCiTimeout(
        input.mappings
          .filter((m) => !results.has(m.id))
          .map((m) => m.ci)
          .join(", "),
      );
    const retryAt =
      read.outcome === "unknown"
        ? read.retryAt
        : state && !state.checks.known
          ? state.checks.retryAt
          : undefined;
    await input.wait(Math.min(left, Math.max(input.pollMs ?? 30000, (retryAt ?? 0) - input.now())));
  }
}
