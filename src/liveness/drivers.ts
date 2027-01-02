import { NO_CODE_HOST } from "../code-host";
import { isLocalRepository, repositoryIdOf } from "../core";
import {
  type CheckHold,
  type Job,
  heldChecksSteps,
  itemPhaseSourcesSteps,
  listLastWorkItemEventTimesSteps,
  listPolicyOutagesSteps,
  listStartupPausesSteps,
  listWorkItemRepositoriesSteps,
  questionDeliverySteps,
  runnerCapacityWait,
  stepLifeSteps,
  unfinishedItemIdsSteps,
  type Q,
  type StepLife,
  type Steps,
} from "../db";
import { itemIssueVmStatusSteps } from "../issue-vm";
import { currentPhasesForItemsSteps } from "../item-phase";
import type { ItemDriver, StuckWork } from "./http-contracts";

type Payload = {
  checkHold?: string;
  usageLimitUntil?: number;
};

function parkedJobWait(
  job: Pick<Job, "id" | "payload" | "createdAt">,
  checks: ReadonlyMap<string, Pick<CheckHold, "line" | "probeJobId">>,
) {
  const payload = job.payload as Payload;
  const capacity = runnerCapacityWait(payload);
  if (capacity)
    return {
      reason: "capacity",
      since: capacity.since,
      text: capacity.reason ?? "Waiting for a runner",
    };
  const check = payload.checkHold && checks.get(payload.checkHold);
  if (check && check.probeJobId !== job.id)
    return { reason: "check_hold", since: job.createdAt, text: check.line };
  return null;
}

function firstDriver(
  state: ItemDriver["state"],
  stateSince: number,
  { jobs: [job], questions: [question], execution }: StepLife,
  work: { live: boolean; acknowledgedAt: number | null } | undefined,
  wait: { since: number } | null,
): Pick<ItemDriver, "driver" | "since"> {
  if (job) return { driver: "job", since: job.createdAt };
  if (work?.live) return { driver: "runner", since: work.acknowledgedAt ?? stateSince };
  if (question) return { driver: "question", since: question.createdAt };
  if (wait) return { driver: "wait", since: wait.since };
  if (state === "proposed" || state === "paused" || state === "planning")
    return { driver: "person", since: stateSince };
  // Why: The scheduler drives a turn that has no command yet, so that one still needs somebody who wakes it.
  if (execution && !execution.held)
    return { driver: execution.state === "away" ? "runner" : "job", since: execution.createdAt };
  return { driver: "none", since: stateSince };
}

export function* itemDriversSteps(
  q: Q,
  now: number,
  options: { workspaceId?: string; codeHostMissing?: boolean } = {},
): Steps<StuckWork> {
  const counts = { job: 0, runner: 0, question: 0, wait: 0, person: 0, none: 0 };
  const items: ItemDriver[] = [];
  const ids = yield* unfinishedItemIdsSteps(q, options.workspaceId);
  if (!ids.length) return { counts, items };
  const sources = yield* itemPhaseSourcesSteps(q, ids, now);
  const lives = yield* stepLifeSteps(q, ids, now);
  const checks = yield* heldChecksSteps(q);
  const failed = yield* questionDeliverySteps(
    q,
    [...lives.values()].flatMap(({ questions }) => questions.map((row) => row.id)),
  );
  const events = yield* listLastWorkItemEventTimesSteps(q, ids);
  const bindings = yield* listWorkItemRepositoriesSteps(q, ids);
  const outages = new Map(
    (yield* listPolicyOutagesSteps(q)).map((row) => [row.repository.toLowerCase(), row]),
  );
  const pauses = new Map(
    (yield* listStartupPausesSteps(q)).map((row) => [row.repository.toLowerCase(), row]),
  );
  for (const [workspaceId, group] of Map.groupBy(sources.items, (item) => item.workspaceId)) {
    if (options.workspaceId !== undefined && workspaceId !== options.workspaceId) continue;
    const phases = yield* currentPhasesForItemsSteps(
      q,
      { ...sources, items: group },
      now,
      {
        workspaceId,
        runnerNames: "all",
        issues: new Set(group.map((item) => item.identifier)),
        accessDetail: true,
      },
      function* (read, id, at) {
        return (yield* itemIssueVmStatusSteps(read, id, at)).phase;
      },
    );
    for (const item of group) {
      const { id, state } = item;
      const stateSince = item.stateSince ?? item.createdAt;
      const phase = phases.get(id)?.currentPhase;
      const work = sources.work.get(id);
      const life = lives.get(id)!;
      const [job] = life.jobs;
      const open = life.questions;
      const wait = (reason: string, since: number | null, text: string | null) => ({
        reason,
        since: since ?? stateSince,
        text,
      });
      const waiting = () => {
        const record = life.waits.find(
          (row) =>
            row.itemState === state &&
            row.detail.pausedAt === undefined &&
            row.reason !== "item_clock" &&
            row.reason !== sources.holds.get(id)?.reason,
        );
        if (record?.reason === "issue_vm" && phase?.code.startsWith("issue_vm_"))
          return wait(record.reason, record.since, phase.text);
        if (record) return wait(record.reason, record.since, record.line || null);
        const setup = sources.setupHolds.get(id);
        if (state === "queued" && setup)
          return wait("runner_setup", setup.since, phase?.text ?? null);
        const binding = bindings.get(id);
        const repo = binding ? repositoryIdOf(binding).toLowerCase() : "";
        if (state === "queued" && repo) {
          if (options.codeHostMissing && !isLocalRepository(repo))
            return wait("code_host_missing", stateSince, NO_CODE_HOST);
          const outage = outages.get(repo);
          if (outage)
            return wait("policy_outage", outage.startedAt, "Waiting for repository policy");
          const pause = pauses.get(repo);
          if (pause && pause.probeItemId !== id)
            return wait("startup_pause", pause.since, pause.line);
        }
        if (job?.status === "pending") {
          const until = (job.payload as Payload).usageLimitUntil;
          if (until && until > now)
            return wait("usage_limit", job.createdAt, "Waiting for agent quota");
          const parked = parkedJobWait(job, checks);
          if (parked) return parked;
        }
        if (state !== "queued") return null;
        if (
          phase?.code.startsWith("issue_vm_") &&
          !["issue_vm_ready", "issue_vm_online", "issue_vm_failed"].includes(phase.code)
        )
          return wait("issue_vm", phase.since ? Date.parse(phase.since) : null, phase.text);
        const hold = sources.holds.get(id);
        if (hold)
          return wait(
            hold.reason === "paused" ? "startup_pause" : hold.reason,
            hold.since,
            phase?.text ?? null,
          );
        return null;
      };
      const parked = waiting();
      const { driver, since } = firstDriver(state, stateSince, life, work, parked);
      const signal = phase?.lastSignalAt ? Date.parse(phase.lastSignalAt) : stateSince;
      counts[driver]++;
      items.push({
        itemId: id,
        key: item.identifier,
        state,
        stateSince,
        stateAgeMs: Math.max(0, now - stateSince),
        driver,
        since,
        lastProgressAt: Math.max(events.get(id) ?? stateSince, signal),
        waitReason: parked?.reason ?? null,
        waitText: parked?.text ?? (phase?.kind === "waiting" ? phase.text : null),
        jobId: job?.id ?? null,
        jobKind: job?.queue ?? null,
        questionDeliveryFailed: open.some((row) => failed.has(row.id)),
      });
    }
  }
  items.sort(
    (a, b) =>
      Number(b.driver === "none") - Number(a.driver === "none") ||
      a.since - b.since ||
      a.itemId.localeCompare(b.itemId),
  );
  return { counts, items };
}
