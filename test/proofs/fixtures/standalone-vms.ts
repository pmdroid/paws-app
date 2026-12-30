import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeStep } from "../../../src/acp/testing/script";
import { runnerSleepLeftovers } from "../../../src/runner-cli";
import { issueVmReconciler } from "../../../src/runner-cli/daemon";
import {
  createFakeIssueVmDiskHelper,
  createFakeIssueVmUnits,
  createRunnerHostSampler,
  issueVmDisks,
  openRunnerDaemon,
  type IssueVmDisks,
  type IssueVmUnits,
} from "../../../src/runner-daemon";
import {
  createRunnerResultDirectory,
  readRunnerJob,
  readRunnerJobInputs,
  runnerRepositoryBlobsPath,
  runnerRepositoryBundlePath,
  runnerAgentCredentials,
  type RunnerBrokerClient,
} from "../../../src/runner-execution";
import {
  readRunnerAnswer,
  runnerCheckpointPublishedId,
  runnerCheckpointRequestId,
} from "../../../src/runner-answers";
import { openRunnerHealthRuntime } from "../../../src/runner-health-runtime";
import { writeAgentStatus, writeInstalledAgent } from "../../agent-package";
import { readAgentList, type RunnerCommand } from "../../../src/runner-protocol";
import {
  openRunnerAgents,
  openRunnerRuntime,
  type RunnerAgents,
} from "../../../src/runner-runtime";
import { executeRunnerCommand, type RunnerWorkerOptions } from "../../../src/runner-worker";
import { CURRENT_RUNNER_RELEASE } from "../../pglite-fixtures";

export type PawsAddresses = { controlPlaneUrl: string; serverCa?: string };
export type AgentSteps = (command: RunnerCommand) => FakeStep[];
export type AgentPrograms = (
  command: RunnerCommand,
  home: string,
) => Pick<RunnerWorkerOptions, "launch" | "providerCli" | "runAgent">;

/* Why: A runner saves unfinished work every 20 minutes. A proof can't wait that long. */
const CHECKPOINT_EVERY_MS = 2_000;

const TICK_MS = 1_000;
const fakeAgent = new URL("../../../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

function every(work: () => Promise<unknown>, failed: (error: unknown) => void) {
  const stopping = new AbortController();
  const running = (async () => {
    while (!stopping.signal.aborted) {
      await work().catch(failed);
      await Bun.sleep(TICK_MS);
    }
  })();
  return async () => {
    stopping.abort();
    await running;
  };
}

function privateFolder(path: string, mode = 0o700): string {
  mkdirSync(path, { recursive: true });
  chmodSync(path, mode);
  return path;
}

// Why: Room for three VMs whatever computer the proof runs on.
const size = {
  cpuCount: 16,
  memoryTotalBytes: 64 * 1024 ** 3,
  memoryAvailableBytes: 60 * 1024 ** 3,
};
const release = { runnerVersion: CURRENT_RUNNER_RELEASE };

/* Why: One issue VM without the VM. It is the real runner an issue VM starts, joined with the token
 * its host was given; only the coding agent inside it is fake.
 */
export async function startVm(input: {
  id: string;
  root: string;
  token: string;
  paws: PawsAddresses;
  steps: AgentSteps;
  models?: readonly string[];
  openCode?: boolean;
  programs?: AgentPrograms;
  agents?: (root: string) => RunnerAgents;
  ran: (command: RunnerCommand) => void;
  finished?: (command: RunnerCommand) => void;
  enrolled?: (runnerId: string) => void;
  agentScript?: string;
  failed: (error: unknown) => void;
}) {
  const { id, root, failed } = input;
  const uid = process.getuid!();
  // Invariant: An issue VM keeps sign-ins in memory only, and the runner checks that.
  const memory = mkdtempSync("/dev/shm/paws-standalone-");
  const home = privateFolder(join(memory, "agent"));
  const agentRoot = privateFolder(join(memory, "runtime"));
  const sample = createRunnerHostSampler({ workRoot: root });
  const daemon = openRunnerDaemon({
    root: privateFolder(join(root, "runner")),
    ...input.paws,
    sampleHost: () => ({ ...sample(), ...release }),
    // Why: On an issue VM OpenCode's sign-in needs an agent user of its own, and a proof has one user.
    agentCredentials: runnerAgentCredentials(home, !input.openCode),
    memorySignIns: () => true,
    signInsLeft: () => runnerSleepLeftovers(home, true, agentRoot),
  });
  const paired = await daemon.enroll(`paws-vm-${id.toLowerCase()}`, input.token);
  assert(paired.phase === "paired");
  input.enrolled?.(paired.runnerId);

  const spool = {
    root: privateFolder(join(root, "spool"), 0o700),
    runnerUid: uid,
  };
  const results = {
    root: privateFolder(join(root, "results"), 0o700),
    runnerUid: uid,
  };
  const scripts = privateFolder(join(root, "scripts"));
  const workRoot = privateFolder(join(root, "work"));
  const running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  const broker: RunnerBrokerClient = {
    async start(executionId) {
      const job = readRunnerJob(spool, executionId);
      const { command } = job;
      input.ran(command);
      const programs = input.programs?.(command, home);
      const route = "account" in command ? command.account?.route : undefined;
      const model = "profile" in command ? (command.profile.model ?? "test-model") : "test-model";
      const script = join(scripts, `${executionId}.json`);
      writeFileSync(
        script,
        JSON.stringify({
          model,
          models: [
            ...new Set([
              model,
              // Why: OpenCode offers a provider's model under the name that Paws gave that provider.
              ...(route ? [`paws/${route.model}`] : []),
              ...(input.models ?? []),
            ]),
          ],
          promptCapabilities: { embeddedContext: true },
          steps: [...input.steps(command), { type: "end", stopReason: "end_turn" }],
        }),
      );
      const abort = new AbortController();
      const hasBundle = ["run", "review", "checks"].includes(command.type);
      const blobs = hasBundle ? runnerRepositoryBlobsPath(spool, executionId) : undefined;
      async function waitForAnswer(requestId: string, signal: AbortSignal) {
        for (;;) {
          signal.throwIfAborted();
          const found = readRunnerAnswer(spool, executionId, requestId);
          if (found) return { answer: found.answer };
          await Bun.sleep(TICK_MS);
        }
      }
      const work = executeRunnerCommand({
        ...(hasBundle ? { repositoryBundle: runnerRepositoryBundlePath(spool, executionId) } : {}),
        ...(blobs ? { repositoryBlobs: blobs } : {}),
        job,
        inputs: readRunnerJobInputs(spool, executionId),
        outputDirectory: createRunnerResultDirectory(results, executionId),
        workRoot,
        home,
        checkpointIntervalMs: CHECKPOINT_EVERY_MS,
        signal: abort.signal,
        checkpointPublished(sequence) {
          return (
            readRunnerAnswer(spool, executionId, runnerCheckpointPublishedId(sequence))?.answer ??
            null
          );
        },
        async checkpoint(sequence, signal) {
          await waitForAnswer(runnerCheckpointRequestId(sequence), signal);
        },
        answer: waitForAnswer,
        launch: programs?.launch ?? {
          command: process.execPath,
          args: ["--no-env-file", input.agentScript ?? fakeAgent, `${script}.log`, script],
        },
        runAgent: programs?.runAgent,
        providerCli: programs?.providerCli,
        loginCommand: async () => ({ exitCode: 0, stdout: '{"loggedIn":true}', stderr: "" }),
      });
      const done = work
        .then(() => input.finished?.(command))
        .catch(failed)
        .finally(() => running.delete(executionId));
      running.set(executionId, { abort, done });
      return { alreadyAdmitted: false };
    },
    async stop(executionId) {
      const found = running.get(executionId);
      found?.abort.abort();
      await found?.done;
    },
    alive: (executionId) => running.has(executionId),
  };
  const shared = { daemon, spool, results, broker, onError: failed };
  const runtime = await openRunnerRuntime({
    ...shared,
    root: privateFolder(join(root, "runtime")),
    agents: input.agents?.(privateFolder(join(root, "agents"))),
    repositoryRoot: privateFolder(join(root, "repositories")),
    agentRoot,
    home,
  });
  const health = await openRunnerHealthRuntime({
    ...shared,
    root: privateFolder(join(root, "health")),
  });
  const stopTicks = every(async () => {
    await runtime.tick();
    await health.tick();
  }, failed);
  return async () => {
    await stopTicks();
    for (const executionId of [...running.keys()]) await broker.stop(executionId);
    await Promise.all([runtime.stop(), health.stop()]);
    daemon.close();
    rmSync(memory, { recursive: true, force: true });
  };
}

function simulatedInstaller(root: string): RunnerAgents {
  const base = join(root, "opt");
  const status = join(root, "status.json");
  const agents = openRunnerAgents({ base, status, requests: join(root, "requests.json") });
  let installed: string | undefined;
  return {
    ...agents,
    apply(list) {
      agents.apply(list);
      if (!list || list === installed) return;
      const receipts = readAgentList(list).map((target) => [
        target.agent,
        writeInstalledAgent(base, target, "exit 1", target.review ? "exit 1" : undefined),
      ]);
      writeAgentStatus(status, Object.fromEntries(receipts));
      installed = list;
    },
  };
}

/* Why: The VM host's own runner and its own reconcile loop, with fake VM units. Paws creates, names
 * and stops the VMs, and each one joins with the token Paws made for it.
 */
export async function startVmHost(input: {
  root: string;
  token: string;
  paws: PawsAddresses;
  steps: AgentSteps;
  models?: readonly string[];
  openCode?: boolean;
  programs?: AgentPrograms;
  agents?: (root: string) => RunnerAgents;
  machines?: (addresses: PawsAddresses) => {
    units: IssueVmUnits;
    disks: IssueVmDisks;
    stop(): Promise<void>;
  };
}) {
  const failures: string[] = [];
  const failed = (error: unknown) =>
    void failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  const ran: { vm: string; command: RunnerCommand }[] = [];
  const vms = new Map<string, Promise<() => Promise<void>>>();
  const tokens = join(input.root, "vm-tokens");
  const sample = createRunnerHostSampler({ workRoot: input.root });
  const daemon = openRunnerDaemon({
    root: privateFolder(join(input.root, "host")),
    ...input.paws,
    allowedRepositories: [],
    sampleHost: () => ({ ...sample(), ...release, ...size }),
  });
  assert((await daemon.enroll("Home server", input.token)).phase === "paired");
  const fake = createFakeIssueVmUnits();
  const idOf = (unit: string) => unit.slice("paws-issue-vm@".length).split("-")[0]!;
  const units: typeof fake.units = {
    ...fake.units,
    async start(unit) {
      await fake.units.start(unit);
      const id = idOf(unit);
      const started = startVm({
        id,
        root: privateFolder(join(input.root, "vms", id)),
        token: readFileSync(join(tokens, id), "utf8").split("\n")[0]!,
        paws: input.paws,
        steps: input.steps,
        models: input.models,
        openCode: input.openCode,
        programs: input.programs,
        agents: input.agents ?? simulatedInstaller,
        ran: (command) => void ran.push({ vm: id, command }),
        failed,
      });
      started.catch(failed);
      vms.set(id, started);
    },
    async stop(unit) {
      await fake.units.stop(unit);
      const id = idOf(unit);
      const stop = await vms.get(id);
      vms.delete(id);
      await stop?.();
    },
  };
  let clock = 0;
  const machines = input.machines?.(input.paws);
  const reconcile = issueVmReconciler(
    daemon,
    machines?.units ?? units,
    () => (clock += 60_000),
    tokens,
    machines?.disks ??
      issueVmDisks(
        createFakeIssueVmDiskHelper({ poolBytes: 1024 ** 4, baseBytes: 1024 ** 3 }).helper,
      ),
  );
  const tick = async () => {
    await daemon.heartbeat();
    await reconcile();
  };
  let stopTicks = every(tick, failed);
  return {
    ran,
    failures,
    idle: () => vms.size === 0,
    async whileIdle(restart: () => Promise<void>, lostVm?: string) {
      await stopTicks();
      if (lostVm) {
        const unit = [...fake.active].find((name) => idOf(name) === lostVm);
        if (unit) await units.stop(unit);
      }
      assert.equal(vms.size, 0);
      await restart();
      stopTicks = every(tick, failed);
    },
    started: () =>
      fake.calls.filter((call) => call.startsWith("start ")).map((call) => idOf(call.slice(6))),
    async stop() {
      await stopTicks();
      await machines?.stop();
      for (const vm of vms.values()) await (await vm.catch(() => undefined))?.();
      daemon.close();
    },
  };
}
