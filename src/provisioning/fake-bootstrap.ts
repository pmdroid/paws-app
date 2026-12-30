import {
  BootstrapError,
  type BootstrapStep,
  type EnrolledRunner,
  type RunnerBootstrap,
  type InstallStatus,
  type JoinNetworkResult,
  type StartInstallResult,
  type NetworkJoinFailure,
} from "./bootstrap";

export type FakeBootstrapCall =
  | { step: "startInstall"; vm: string }
  | { step: "installStatus"; vm: string }
  | { step: "installFailure"; vm: string }
  | { step: "stageToken"; vm: string }
  | { step: "joinNetwork"; vm: string }
  | { step: "enroll"; vm: string }
  | { step: "startRunner"; vm: string }
  | { step: "resetIdentity"; vm: string }
  | { step: "installAgents"; vm: string }
  | { step: "sealImage"; vm: string }
  | { step: "checkImage"; vm: string };

export type FakeBootstrapOptions = {
  runnerVersion?: string;
  installKey?: string;
  enroll?: (vm: string, token: string) => Promise<EnrolledRunner> | EnrolledRunner;
  installPolls?: number;
  installLogTail?: string;
  tailnet?: JoinNetworkResult;
};

export type FakeBootstrap = RunnerBootstrap & {
  readonly calls: FakeBootstrapCall[];
  readonly staged: Map<string, string>;
  readonly tokens: string[];
  readonly installed: Set<string>;
  readonly agentRequests: string[];
  readonly agentLists: Map<string, string>;
  fail(
    step: FakeBootstrapCall["step"],
    message: string,
    times?: number,
    join?: NetworkJoinFailure | "unreachable",
  ): void;
  scriptInstallStatus(status: InstallStatus, times?: number): void;
};

const STEP: Record<FakeBootstrapCall["step"], BootstrapStep> = {
  startInstall: "install",
  installStatus: "status",
  installFailure: "status",
  stageToken: "token",
  joinNetwork: "network",
  enroll: "enroll",
  startRunner: "start",
  resetIdentity: "reset",
  installAgents: "image",
  sealImage: "image",
  checkImage: "image",
};

export function createFakeBootstrap(options: FakeBootstrapOptions = {}): FakeBootstrap {
  const calls: FakeBootstrapCall[] = [];
  const staged = new Map<string, string>();
  const tokens: string[] = [];
  const installed = new Set<string>();
  const agentRequests: string[] = [];
  const agentLists = new Map<string, string>();
  const running = new Map<string, number>();
  type Failure = { step: FakeBootstrapCall["step"]; message: string; times: number };
  const failures: (Failure & { join?: NetworkJoinFailure | "unreachable" | undefined })[] = [];
  const statuses: { status: InstallStatus; times: number }[] = [];
  const enrolled = new Map<string, EnrolledRunner>();

  function record(step: FakeBootstrapCall["step"], vm: string): void {
    calls.push({ step, vm });
    const index = failures.findIndex((entry) => entry.step === step);
    const failure = failures[index];
    if (failure === undefined) return;
    failure.times -= 1;
    if (failure.times <= 0) failures.splice(index, 1);
    const { join } = failure;
    const unreachable = join === "unreachable";
    throw Object.assign(
      new BootstrapError(STEP[step], `${vm}: ${failure.message}`, {
        join: unreachable ? undefined : join,
      }),
      { unreachable },
    );
  }

  function scripted(): InstallStatus | null {
    const next = statuses[0];
    if (next === undefined) return null;
    next.times -= 1;
    if (next.times <= 0) statuses.shift();
    return next.status;
  }

  return {
    runnerVersion: options.runnerVersion,
    installKey: options.installKey ?? "fake-install",
    calls,
    staged,
    tokens,
    installed,
    agentRequests,
    agentLists,

    fail(step, message, times = 1, join) {
      failures.push({ step, message, times, join });
    },

    scriptInstallStatus(status, times = 1) {
      statuses.push({ status, times });
    },

    async startInstall(vm, token): Promise<StartInstallResult> {
      record("startInstall", vm);
      if (installed.has(vm)) return "succeeded";
      if (running.has(vm)) return "running";
      tokens.push(token);
      staged.set(vm, token);
      running.set(vm, options.installPolls ?? 1);
      return "started";
    },

    async installStatus(vm) {
      record("installStatus", vm);
      const status = scripted();
      if (status !== null) {
        if (status === "succeeded") installed.add(vm);
        if (status !== "running") running.delete(vm);
        return status;
      }
      if (installed.has(vm)) return "succeeded";
      const left = running.get(vm);
      if (left === undefined) return "failed";
      if (left > 0) {
        running.set(vm, left - 1);
        return "running";
      }
      running.delete(vm);
      installed.add(vm);
      return "succeeded";
    },

    async installFailure(vm) {
      record("installFailure", vm);
      return options.installLogTail ?? null;
    },

    async stageToken(vm, token) {
      record("stageToken", vm);
      tokens.push(token);
      staged.set(vm, token);
    },

    async joinNetwork(vm) {
      record("joinNetwork", vm);
      return options.tailnet ?? "skipped";
    },

    async enroll(vm) {
      record("enroll", vm);
      const done = enrolled.get(vm);
      if (done !== undefined) {
        staged.delete(vm);
        return done;
      }
      const token = staged.get(vm);
      staged.delete(vm);
      if (token === undefined) throw new BootstrapError("enroll", `${vm}: no token is staged.`);
      const runner = options.enroll
        ? await options.enroll(vm, token)
        : { runnerId: `runner-${vm}`, workspaceId: "workspace" };
      enrolled.set(vm, runner);
      return runner;
    },

    async startRunner(vm, _mode, agentsSha256) {
      record("startRunner", vm);
      if (agentsSha256) agentLists.set(vm, agentsSha256);
    },

    async resetIdentity(vm) {
      record("resetIdentity", vm);
      enrolled.delete(vm);
    },

    async installAgents(vm, requests) {
      record("installAgents", vm);
      agentRequests.push(requests);
    },

    async sealImage(vm) {
      record("sealImage", vm);
    },

    async checkImage(vm) {
      record("checkImage", vm);
    },
  };
}
