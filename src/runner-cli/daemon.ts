import { journalCaught, journalRejection } from "../journal";
import { existsSync, lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createRunnerHostMetricsReporter,
  isIdentityRejected,
  issueVmDisks,
  reconcileIssueVms,
  runningIssueVmIds,
  systemdIssueVmDiskHelper,
  systemdIssueVmUnits,
  type IssueVmDisks,
  type IssueVmHostView,
  type IssueVmSleepRefusal,
  type IssueVmUnits,
  type RunnerDaemon,
} from "../runner-daemon";
import { openRunnerHealthRuntime } from "../runner-health-runtime";
import { openRunnerRetroRuntime } from "../runner-retro-runtime";
import {
  RUNNER_AGENT_ENV_ROOT,
  RUNNER_WORK_SWEEP_EVERY_MS,
  RUNNER_WORK_ROOT,
  startAgentSweep,
  resetUnknownAgentUnits,
  repairRunnerOwnedAgentFiles,
  createRunnerSkillInstaller,
  createRunnerSpoolCleaner,
  createRunnerWorkCleaner,
  type RunnerAgentUser,
  type RunnerWorkCleaner,
} from "../runner-execution";
import { openRunnerAgents, openRunnerRuntime } from "../runner-runtime";
import { createRunnerStorageCleaner } from "../storage-cleanup";
import { createRunnerStorageReporter } from "../storage-usage";

const ISSUE_VM_UNIT = "/etc/systemd/system/paws-issue-vm@.service";
const ISSUE_VM_DISK_UNIT = "/etc/systemd/system/paws-issue-vm-disk@.service";
const ISSUE_VM_EVERY_MS = 30_000;
const ISSUE_VM_ENROLL_DIR = "/var/lib/paws-runner/issue-vm-enroll";

export function issueVmReconciler(
  daemon: {
    issueVmHost(
      running: string[],
      refused?: IssueVmSleepRefusal[],
      disks?: string[],
    ): Promise<IssueVmHostView>;
  },
  units: IssueVmUnits | null,
  now: () => number = Date.now,
  enrollDir = ISSUE_VM_ENROLL_DIR,
  disks: IssueVmDisks | null = null,
) {
  let at = 0;
  let held: string[] | undefined;
  const stage = (id: string, token: string, packages: string[] = []) => {
    mkdirSync(enrollDir, { recursive: true, mode: 0o700 });
    const staged = join(enrollDir, `.${id}`);
    writeFileSync(staged, packages.length ? `${token}\n${packages.join(" ")}` : token, {
      mode: 0o600,
    });
    renameSync(staged, join(enrollDir, id));
  };
  return async () => {
    if (units === null || now() < at) return;
    at = now() + ISSUE_VM_EVERY_MS;
    try {
      const running = async () => runningIssueVmIds(await units.active());
      const sent = held;
      const view = await daemon.issueVmHost(await running(), [], sent);
      const result = await reconcileIssueVms(units, view, stage, disks);
      held = result.disks && result.disks.length <= 500 ? result.disks.sort() : undefined;
      const refused = result.refused.map(({ machine, reason }) => ({ id: machine.id, reason }));
      const changed =
        result.started.length > 0 || result.stopped.length > 0 || held?.join() !== sent?.join();
      if (view.vmHost && (changed || refused.length > 0))
        await daemon.issueVmHost(await running(), refused, held);
    } catch (error) {
      journalCaught(error, "runner-cli/daemon.issueVmReconciler", null);
    }
  };
}

export async function runPairedDaemon(
  daemon: RunnerDaemon,
  ids: {
    runnerUid: number;
    agentUid: number;
    pawsAgentUid: number;
    agentGid: number;
    resultsGid: number;
    agentUser: RunnerAgentUser;
  },
  signal: AbortSignal,
  reportFailure: (error: Error) => void,
  onHealth?: (failure: string | null) => void,
): Promise<void> {
  const report = (error: Error) => {
    if (!isIdentityRejected(error)) reportFailure(error);
  };
  signal.throwIfAborted();
  if (daemon.status().phase !== "paired") throw new Error("Runner must be paired");
  repairRunnerOwnedAgentFiles("/var/lib/paws-agent", ids.runnerUid);
  const root = "/var/lib/paws-runner";
  for (const name of ["runtime", "health", "retro", "repositories", "skills"]) {
    const path = join(root, name);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const info = lstatSync(path);
    if (!info.isDirectory() || info.uid !== ids.runnerUid || (info.mode & 0o7777) !== 0o700)
      throw new Error("Runner runtime directory must be private");
  }
  const shared = {
    daemon,
    spool: { root: "/var/lib/paws-runner-spool", runnerUid: ids.runnerUid, agentGid: ids.agentGid },
    results: {
      root: "/var/lib/paws-agent-results",
      runnerUid: ids.runnerUid,
      agentUid: ids.agentUid,
      pawsAgentUid: ids.pawsAgentUid,
      resultsGid: ids.resultsGid,
    },
    agentUser: ids.agentUser,
    onError: report,
  };
  const skills = createRunnerSkillInstaller({
    root: join(root, "skills"),
    download: (skill) => daemon.downloadSkill(skill),
    onError: report,
  });
  let cleaner: RunnerWorkCleaner | undefined;
  const sweeps: ((closing?: boolean) => Promise<void>)[] = [];
  let sweeping: Promise<void> | undefined;
  const release = (runIds: readonly string[]) => {
    void cleaner
      ?.released(runIds)
      .catch(journalRejection("runner-cli/daemon.runPairedDaemon.released", report, null));
  };
  await resetUnknownAgentUnits(shared.spool);
  const runtime = await openRunnerRuntime({
    ...shared,
    onFinishedRuns: release,
    root: join(root, "runtime"),
    repositoryRoot: join(root, "repositories"),
    home: root,
    skills,
    agents: openRunnerAgents({ onError: report }),
    concurrency: () => daemon.capacity(),
  });
  const storage = createRunnerStorageReporter({ root, daemon });
  const hostMetrics = createRunnerHostMetricsReporter({ daemon });
  let health: Awaited<ReturnType<typeof openRunnerHealthRuntime>> | undefined;
  let retro: Awaited<ReturnType<typeof openRunnerRetroRuntime>> | undefined;
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      const results = await Promise.allSettled([
        runtime.stop(),
        health?.stop(),
        retro?.stop(),
        storage.stop(),
        hostMetrics.stop(),
      ]);
      if (results.some((result) => result.status === "rejected"))
        throw new Error("Runner shutdown failed");
    })());
  const interrupt = () => {
    void stop().catch(journalRejection("runner-cli/daemon.runPairedDaemon.stop", report, null));
  };
  try {
    signal.throwIfAborted();
    health = await openRunnerHealthRuntime({
      ...shared,
      root: join(root, "health"),
      ...(onHealth ? { onHealth } : {}),
      conversations: () => daemon.conversationCapacity(),
    });
    signal.throwIfAborted();
    retro = await openRunnerRetroRuntime({ ...shared, root: join(root, "retro") });
    signal.throwIfAborted();
    signal.addEventListener("abort", interrupt, { once: true });
    const [healthNow, retroNow] = [health, retro];
    const cleanups = createRunnerStorageCleaner({
      root,
      daemon,
      workers: () => [runtime.workerLogs, healthNow.workerLogs, retroNow.workerLogs],
    });
    const holds = () =>
      new Set([
        ...runtime.holds(),
        ...healthNow.holds(),
        ...retroNow.status().active.map((entry) => entry.executionId),
      ]);
    const queueSweep = (name: string, held: () => boolean) =>
      new Promise<Awaited<ReturnType<typeof startAgentSweep>> | undefined>((resolve, reject) => {
        sweeps.push(async (closing) => {
          try {
            resolve(closing || held() ? undefined : await startAgentSweep(name));
          } catch (error) {
            reject(error);
          }
        });
      });
    cleaner = createRunnerWorkCleaner({
      workRoot: RUNNER_WORK_ROOT,
      signal,
      holds,
      ...(ids.agentUser === "paws-agent"
        ? {
            agentSweep: {
              remove: async (name, held) => (await queueSweep(name, held))?.bytes,
              trim: queueSweep,
              docker: () => startAgentSweep("docker"),
              stamp: join(root, "docker-sweep"),
            },
          }
        : {}),
    });
    const spool = createRunnerSpoolCleaner({
      spool: shared.spool,
      signal,
      holds,
      agentLogs: RUNNER_AGENT_ENV_ROOT,
    });
    const vmHost = existsSync(ISSUE_VM_UNIT);
    const reconcileVms = issueVmReconciler(
      daemon,
      vmHost ? systemdIssueVmUnits() : null,
      Date.now,
      ISSUE_VM_ENROLL_DIR,
      vmHost && existsSync(ISSUE_VM_DISK_UNIT) ? issueVmDisks(systemdIssueVmDiskHelper()) : null,
    );
    let sweepAt = 0;
    while (!signal.aborted) {
      if (daemon.identityReplaced()) throw new Error("Runner identity was replaced.");
      if (daemon.identityRetryIn() > 0) {
        await delay(1000, undefined, { signal });
        continue;
      }
      try {
        if (Date.now() >= sweepAt) {
          sweepAt = Date.now() + RUNNER_WORK_SWEEP_EVERY_MS;
          void cleaner
            .sweep()
            .catch(journalRejection("runner-cli/daemon.runPairedDaemon.sweep", report, null));
          void spool
            .sweep()
            .catch(journalRejection("runner-cli/daemon.runPairedDaemon.spool", report, null));
        }
        if (!signal.aborted) await reconcileVms();
        const sweep = sweeping ? undefined : sweeps.shift();
        if (sweep)
          sweeping = sweep().finally(() => {
            sweeping = undefined;
          });
        if (!signal.aborted) await runtime.tick(!sweeping);
        if (!signal.aborted) await health.tick(!sweeping);
        if (!signal.aborted) await retro.tick();
        if (!signal.aborted) await storage.tick();
        if (!signal.aborted) hostMetrics.tick();
        if (!signal.aborted) await cleanups.tick();
      } catch (error) {
        if (!isIdentityRejected(error)) journalCaught(error, "daemon.runPairedDaemon.tick", null);
        if (!signal.aborted)
          report(error instanceof Error ? error : new Error("Runner operation failed"));
      }
      await delay(1000, undefined, { signal });
    }
  } finally {
    signal.removeEventListener("abort", interrupt);
    for (const sweep of sweeps.splice(0)) await sweep(true);
    await stop();
    await sweeping;
  }
}
