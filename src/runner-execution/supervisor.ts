import { journalCaught } from "../journal";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { externalProvider } from "../runner-protocol";
import { ExecutionIdSchema } from "./jobs";
import { executionScope, executionTag, startTime, stopExecutionProcesses } from "./processes";
import { readRunnerJob, type RunnerSpool } from "./spool";
import { readRunnerResultFile, type RunnerResults } from "./results";
import type { RunnerBrokerClient } from "./broker";
import type { RunnerSkillInstaller } from "./skills";
import {
  confirmRunnerAccountHold,
  holdRunnerAccountHome,
  openRunnerAccountHome,
  executionAccount,
  releaseRunnerAccountHome,
  runnerAccountHome,
} from "./accounts";
import {
  agentEnvPath,
  agentUnit,
  agentUnitFailure,
  removeAgentEnv,
  removeAgentLog,
  resetAgentUnit,
  RUNNER_AGENT_ENV_ROOT,
  runnerSystemctl,
  writeAgentEnv,
  type RunnerSystemctl,
} from "./agent-unit";

export const RUNNER_SKILLS_ENV = "PAWS_AGENT_SKILLS";

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export const AGENT_DOCKER_SOCKET = "/run/paws-agent-docker/docker.sock";

// Why: systemd removes the socket's directory when the Docker daemon stops, so it stands for the socket.
export function agentDockerEnv(socket = AGENT_DOCKER_SOCKET): Record<string, string> {
  try {
    return lstatSync(dirname(socket), { throwIfNoEntry: false })?.isDirectory()
      ? { DOCKER_HOST: `unix://${socket}` }
      : {};
  } catch (caught) {
    journalCaught(caught, "supervisor.agentDockerEnv.lstatSync", null, "socket not reachable");
    return {};
  }
}

export function createWorkerSupervisor(options: {
  stateRoot: string;
  spool?: RunnerSpool;
  results?: RunnerResults;
  systemctl?: RunnerSystemctl;
  agentEnvRoot?: string;
  agentHome?: string;
  skills?: Pick<RunnerSkillInstaller, "prepareHome" | "hold" | "release">;
  restoreCredentials?: (commandId: string) => void;
  prepareCredentials?: (commandId: string) => Promise<void>;
}): RunnerBrokerClient {
  const agentHome = options.agentHome ?? "/var/lib/paws-agent";
  const systemctl = options.systemctl ?? runnerSystemctl;
  const agentEnvRoot = options.agentEnvRoot ?? RUNNER_AGENT_ENV_ROOT;
  const scope = executionScope(options.stateRoot);
  mkdirSync(options.stateRoot, { recursive: true, mode: 0o700 });
  const held = new Map<string, string>();
  function homeFor(executionId: string): string | undefined {
    if (!options.spool || !options.results) return agentHome;
    const job = readRunnerJob(options.spool, executionId);
    const named = executionAccount(job.command);
    const provider = externalProvider(job.command);
    if (!named || (!provider && !job.returnsSignIn)) return undefined;
    return openRunnerAccountHome(agentHome, named.account, named.agent, {
      folders: false,
      provider,
    });
  }
  function recordedHome(executionId: string): string | undefined {
    if (!options.spool) return;
    try {
      const { command } = readRunnerJob(options.spool, executionId);
      const named = executionAccount(command);
      return named ? runnerAccountHome(agentHome, named.account) : undefined;
    } catch (caughtError3) {
      journalCaught(caughtError3, "supervisor.recordedHome.readRunnerJob", null);
      return;
    }
  }
  function release(executionId: string) {
    const home = held.get(executionId) ?? recordedHome(executionId);
    if (home) releaseRunnerAccountHome(home, executionId);
    held.delete(executionId);
    options.skills?.release(executionId);
  }
  function receipt(executionId: string): string {
    ExecutionIdSchema.parse(executionId);
    return join(options.stateRoot, `${executionId}.pid`);
  }
  function recorded(executionId: string): { pid: number; born: string } | undefined {
    let text: string;
    try {
      text = readFileSync(receipt(executionId), "utf8").trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        journalCaught(error, "supervisor.recorded.trim", null, "optional file may be absent");
        return;
      }
      throw error;
    }
    const [pidText, born] = text.split(" ");
    const pid = Number(pidText);
    if (!born || !Number.isSafeInteger(pid) || pid <= 1) return;
    return { pid, born };
  }
  function logPath(executionId: string): string {
    ExecutionIdSchema.parse(executionId);
    return join(agentEnvRoot, `${executionId}.log`);
  }
  function alive(executionId: string): boolean {
    const worker = recorded(executionId);
    return worker !== undefined && startTime(worker.pid) === worker.born;
  }
  return {
    alive,
    async resume(executionId) {
      if (alive(executionId)) throw new Error("Runner worker is still running");
      await stopExecutionProcesses(scope, (id) => id === executionId);
      try {
        unlinkSync(receipt(executionId));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        journalCaught(error, "supervisor.resume.unlinkSync", null, "optional file may be absent");
      }
      await admit(executionId, true);
    },
    start: (executionId) => admit(executionId, false),
    async exitStatus(executionId) {
      const shown = await systemctl([
        "show",
        "--property=ExecMainCode",
        "--property=ExecMainStatus",
        agentUnit(executionId),
      ]);
      if (shown.code !== 0) return undefined;
      const code = /^ExecMainCode=(1|2|3)$/m.exec(shown.output)?.[1];
      const status = /^ExecMainStatus=(\d{1,3})$/m.exec(shown.output)?.[1];
      if (!code || !status) return undefined;
      return code === "1" ? `code ${status}` : `signal ${status}`;
    },
    async unitResult(executionId) {
      const shown = await systemctl([
        "show",
        "--property=Result",
        "--property=ExecMainCode",
        "--property=ExecMainStatus",
        agentUnit(executionId),
      ]);
      if (shown.code !== 0) return undefined;
      const result = /^Result=([a-z-]{1,64})$/m.exec(shown.output)?.[1];
      // Why: A requested stop removes the env file, but an OOM kill can leave it and report SIGKILL.
      if (
        result === "signal" &&
        /^ExecMainCode=2$/m.test(shown.output) &&
        /^ExecMainStatus=9$/m.test(shown.output) &&
        existsSync(agentEnvPath(agentEnvRoot, executionId))
      )
        return "oom-kill";
      return result;
    },
    log(executionId) {
      try {
        const text = readFileSync(logPath(executionId), "utf8").slice(-4000);
        return text.split("\n").slice(-20).join("\n");
      } catch (caughtError1) {
        journalCaught(caughtError1, "supervisor.log.slice", null);
        return "";
      }
    },
    async resetUnit(executionId) {
      if (!alive(executionId)) await resetAgentUnit(systemctl, agentUnit(executionId));
    },
    discard: (executionId) => removeAgentLog(agentEnvRoot, executionId),
    async stop(executionId) {
      if (existsSync(receipt(executionId))) await stopUnit(executionId);
      await stopExecutionProcesses(scope, (id) => id === executionId);
      release(executionId);
    },
    sweep: () => stopExecutionProcesses(scope, (id) => !alive(id)),
  };
  async function stopUnit(executionId: string) {
    const stopped = await systemctl(["stop", agentUnit(executionId)]);
    if (stopped.code !== 0) throw agentUnitFailure(executionId, "stop", stopped.output);
    removeAgentEnv(agentEnvRoot, executionId);
  }
  function persisted(executionId: string): boolean {
    const results = options.results;
    if (!results) return false;
    try {
      readRunnerResultFile(results, executionId, "result.json");
      return true;
    } catch (error) {
      journalCaught(error, "supervisor.persisted", null, "optional file may be absent");
      return false;
    }
  }
  async function startUnit(
    executionId: string,
    resume: boolean,
    skills: string | undefined,
  ): Promise<number | undefined> {
    writeAgentEnv(agentEnvRoot, executionId, {
      PAWS_RESUME: resume ? "--resume" : "",
      ...(skills ? { [RUNNER_SKILLS_ENV]: skills } : {}),
      ...executionTag(scope, executionId),
      ...agentDockerEnv(),
    });
    const started = await systemctl(["start", agentUnit(executionId)]);
    if (started.code !== 0) {
      removeAgentEnv(agentEnvRoot, executionId);
      throw agentUnitFailure(executionId, "start", started.output);
    }
    const shown = await systemctl([
      "show",
      "--property=MainPID",
      "--value",
      agentUnit(executionId),
    ]);
    const pid = Number(shown.output.trim());
    if (shown.code !== 0 || !Number.isSafeInteger(pid) || pid < 0) {
      if (persisted(executionId)) return undefined;
      await stopUnit(executionId);
      throw new Error("Runner worker did not start");
    }
    /* Why: MainPID is 0 once the worker has exited; its outcome is in its results, as after a
     * crash.
     */
    return pid > 1 ? pid : undefined;
  }
  async function admit(executionId: string, resume: boolean) {
    const path = receipt(executionId);
    const home = homeFor(executionId);
    let fd: number;
    try {
      fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        journalCaught(error, "supervisor.admit.openSync", null, "path may already exist");
        return { alreadyAdmitted: true };
      }
      throw error;
    }
    function discard() {
      try {
        unlinkSync(path);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
        journalCaught(
          unlinkError,
          "supervisor.admit.unlinkSync",
          null,
          "optional file may be absent",
        );
      }
      syncDirectory(options.stateRoot);
    }
    let unit = false;
    try {
      if (home && options.spool && options.results && recordedHome(executionId)) {
        holdRunnerAccountHome(home, executionId, { scope });
        held.set(executionId, home);
        const { command } = readRunnerJob(options.spool, executionId);
        if (!externalProvider(command)) {
          options.restoreCredentials?.(command.id);
          await options.prepareCredentials?.(command.id);
        }
      }
      if (home) options.skills?.prepareHome(home);
      const skills = home ? options.skills?.hold(home, executionId) : undefined;
      const pid = await startUnit(executionId, resume, skills);
      unit = true;
      const born = pid === undefined ? undefined : startTime(pid);
      writeSync(fd, pid === undefined || born === undefined ? "0 exited\n" : `${pid} ${born}\n`);
      fsyncSync(fd);
      const heldHome = held.get(executionId);
      if (heldHome && pid !== undefined && born !== undefined)
        confirmRunnerAccountHold(heldHome, executionId, { scope, pid, born });
      syncDirectory(options.stateRoot);
      return { alreadyAdmitted: false };
    } catch (error) {
      discard();
      if (unit) await stopUnit(executionId);
      release(executionId);
      throw error;
    } finally {
      closeSync(fd);
    }
  }
}
