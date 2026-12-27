import { journalCaught } from "../journal";
import { constants, createHash, createPublicKey, publicEncrypt } from "node:crypto";
import { z } from "zod";
import { isVmName, shellQuote } from "./names";
import { isProvisioningError, type VmExecResult, type VmProvider } from "./types";

export type BootstrapStep =
  | "config"
  | "install"
  | "status"
  | "tailnet"
  | "token"
  | "enroll"
  | "reset"
  | "issue-vm-marker"
  | "account-homes-tmpfs"
  | "swap-file"
  | "credential-store"
  | "image"
  | "start";

export class BootstrapError extends Error {
  readonly step: BootstrapStep;
  join?: TailnetJoinFailure;

  constructor(
    step: BootstrapStep,
    message: string,
    options?: { cause?: unknown; join?: TailnetJoinFailure | undefined },
  ) {
    super(message, options);
    this.name = "BootstrapError";
    this.step = step;
    if (options?.join !== undefined) this.join = options.join;
  }
}

export function isBootstrapError(value: unknown): value is BootstrapError {
  return value instanceof BootstrapError;
}

export type MisePlatform = "linux-x64" | "linux-arm64";

export type MiseRelease = {
  version: string;
  sha256: string;
  platform?: MisePlatform;
};

export type TailscalePlatform = "amd64" | "arm64";

export type TailscaleRelease = {
  version: string;
  sha256: string;
  platform?: TailscalePlatform;
};

export type RunnerBootstrapTailnet = {
  previewTag?: (vm: string) => Promise<string | null>;
  /* Why: Reads the `tailscale-authkey` key at join time. Null skips the `tailnet` step, so a Paws
   * on a public URL provisions as before. With an OAuth client saved it mints a key for this VM.
   */
  authKey: (vm: string, previewTag?: string | null) => string | null | Promise<string | null>;
  /* Why: With it, `authKey` is called only when the VM has to join, so a VM already on the tailnet
   * never costs a minted key. Without it, the key is read first, as before.
   */
  configured?: () => boolean;
  release: TailscaleRelease;
};

export type RunnerBootstrapOptions = {
  provider:
    | VmProvider
    | {
        id: string;
        execVm(
          name: string,
          command: string,
          options: { timeoutMs: number },
        ): Promise<VmExecResult>;
      };
  runnerVersion: string;
  installer: string;
  mise: MiseRelease;
  runnerApiUrl: string;
  controlPlaneUrl: string;
  serverCa: string | null;
  tailnet?: RunnerBootstrapTailnet;
  pollIntervalMs?: number;
  clock?: BootstrapClock;
};

export type BootstrapClock = { now(): number; sleep(ms: number): Promise<void> };

const SYSTEM_CLOCK: BootstrapClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export type InstallStatus = "running" | "succeeded" | "failed";

export type StartInstallResult = "started" | "running" | "succeeded";

export type EnrolledRunner = { runnerId: string; workspaceId: string };

export type JoinTailnetResult = "skipped" | "joined" | "member";

export type TailnetJoinFailure = "rejected" | "unapproved" | "failed";

export type TailnetJoinOutcome = "joined" | TailnetJoinFailure;

export type RunnerBootstrap = {
  readonly runnerVersion?: string;
  /* Why: Names everything an install puts on a VM, so an image made from one is reused only while
   * a new install would give the same result.
   */
  readonly installKey: string;
  startInstall(vm: string, token: string): Promise<StartInstallResult>;
  installStatus(vm: string, mode?: "status-only"): Promise<InstallStatus>;
  installFailure(vm: string, token: string): Promise<string | null>;
  stageToken(vm: string, token: string): Promise<void>;
  joinTailnet(vm: string): Promise<JoinTailnetResult>;
  enroll(vm: string): Promise<EnrolledRunner>;
  startRunner(vm: string, mode?: "issue-vm"): Promise<void>;
  resetIdentity(vm: string): Promise<void>;
  installAgents(vm: string, requests: string, budgetMs: number, check?: () => void): Promise<void>;
  sealImage(vm: string): Promise<void>;
  checkImage(vm: string): Promise<void>;
};

export const BOOTSTRAP_STAGE_DIR = "/var/lib/paws-bootstrap";
export const BOOTSTRAP_UNIT = "paws-bootstrap-install.service";
export const BOOTSTRAP_TOKEN_FILE = `${BOOTSTRAP_STAGE_DIR}/enrollment-token`;
export const BOOTSTRAP_TOKEN_KEY = `${BOOTSTRAP_STAGE_DIR}/token-key.pem`;
export const RUNNER_CONFIG_PATH = "/etc/paws-runner/config.json";
const ISSUE_VM_MARKER = "/etc/paws-runner/issue-vm";
export const BOOTSTRAP_MISE_PATH = "/usr/local/bin/mise";
export const BOOTSTRAP_TAILNET_KEY = `${BOOTSTRAP_STAGE_DIR}/tailnet-key.pem`;
export const BOOTSTRAP_AUTHKEY_FILE = `${BOOTSTRAP_STAGE_DIR}/tailscale-authkey`;
export const BOOTSTRAP_LOG_DIR = "/var/log/paws-bootstrap";
const TAILSCALE_BINARY = "/usr/bin/tailscale";
const TAILSCALED_BINARY = "/usr/sbin/tailscaled";
const TAILSCALED_SERVICE = "tailscaled.service";
const RUNNER_BINARY = "/opt/paws-runner/bin/paws-runner";
const RUNNER_SERVICE = "paws-runner.service";
const AGENT_DOCKER_SOCKET = "/run/paws-agent-docker/docker.sock";
const INSTALL_ERROR_FILE = "install-error";
export const RUNNER_STATE_DIR = "/var/lib/paws-runner";

const SEMVER = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const SHA256 = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{16,256}$/;
const AUTHKEY = /^tskey-[A-Za-z0-9_-]{8,240}$/;
const MAX_INSTALLER_BYTES = 48 * 1024;
const MAX_CA_BYTES = 32768;
const MIN_TOKEN_KEY_BITS = 3072;

export const BOOTSTRAP_EXEC_TIMEOUT_MS = 25_000;
const POLL_INTERVAL_MS = 2_000;
const LOG_TAIL_BYTES = 16 * 1024;
const ENROLL_TIMEOUT_MS = 120_000;
const START_TIMEOUT_MS = 60_000;
const RESET_TIMEOUT_MS = 60_000;
const IMAGE_TIMEOUT_MS = 120_000;
const TAILSCALE_INSTALL_TIMEOUT_MS = 300_000;
const TAILSCALE_JOIN_TIMEOUT_MS = 180_000;
const TAILSCALED_START_TIMEOUT_MS = 90_000;
const TAILNET_REACH_TIMEOUT_MS = 240_000;
const RESOLVED_SETUP_TIMEOUT_MS = 300_000;
const EXE_DEV_RESOLVER = "169.254.169.254";
const RESOLVED_UPSTREAM_CONF = "/etc/systemd/resolved.conf.d/paws-upstream.conf";
export const APT_DPKG_OPTIONS =
  "-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";

const Enrolled = z.strictObject({
  paired: z.literal(true),
  runnerId: z.string().min(1).max(200),
  workspaceId: z.string().min(1).max(200),
});

export function createRunnerBootstrap(options: RunnerBootstrapOptions): RunnerBootstrap {
  const pinned = validate(options);
  const { provider } = options;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const interval = options.pollIntervalMs ?? POLL_INTERVAL_MS;

  async function exec(step: BootstrapStep, vm: string, command: string): Promise<VmExecResult> {
    try {
      return await provider.execVm(vm, command, { timeoutMs: BOOTSTRAP_EXEC_TIMEOUT_MS });
    } catch (error) {
      if (isProvisioningError(error))
        throw new BootstrapError(step, `${vm}: ${error.message}`, { cause: error });
      throw error;
    }
  }

  async function detached(
    step: BootstrapStep,
    name: DetachedStep,
    vm: string,
    script: string,
    budgetMs: number,
    secret?: string,
    check?: () => void,
  ): Promise<VmExecResult> {
    const ended = (what: string, log: string) => {
      const detail = logTail(log, secret);
      return new BootstrapError(step, `${vm}: ${name} ${what}${detail ? `: ${detail}` : "."}`);
    };
    const deadline = clock.now() + budgetMs;
    const started = await exec(step, vm, detachCommand(name, script));
    const pid = started.stdout.trim();
    if (started.exitCode !== 0 || !/^[1-9][0-9]{0,9}$/.test(pid))
      throw failure(step, vm, `could not start ${name}`, started);
    while (true) {
      await clock.sleep(interval);
      check?.();
      const polled = await exec(step, vm, pollCommand(name));
      if (polled.exitCode !== 0) throw failure(step, vm, `could not read ${name}`, polled);
      const newline = polled.stdout.indexOf("\n");
      const state = newline === -1 ? polled.stdout : polled.stdout.slice(0, newline);
      const log = newline === -1 ? "" : polled.stdout.slice(newline + 1);
      const exited = /^exited ([0-9]{1,3})$/.exec(state.trim());
      if (exited) {
        const exitCode = Number(exited[1]);
        return { exitCode, stdout: log, stderr: log };
      }
      if (state.trim() === "lost") throw ended("stopped without an exit status", log);
      if (clock.now() >= deadline) {
        const stopped = await exec(step, vm, stopCommand(name)).catch((error: unknown) => {
          journalCaught(error, "bootstrap.detached.stop", null);
          return null;
        });
        throw ended(
          `did not finish within ${Math.round(budgetMs / 1000)} s and was stopped`,
          stopped?.stdout ?? "",
        );
      }
    }
  }

  async function probe(step: BootstrapStep, vm: string, report = step === "status") {
    const result = await exec(step, vm, PROBE_COMMAND);
    if (result.exitCode !== 0) throw failure(step, vm, "could not read the install state", result);
    const state = parseProbe(result.stdout);
    const status = classify(state, pinned);
    if (report && status === "failed" && state.Error)
      throw new BootstrapError(step, `${vm}: the runner install failed: ${logTail(state.Error)}`);
    return status;
  }

  async function stageToken(vm: string, token: string): Promise<void> {
    const key = await exec("token", vm, TOKEN_KEY_COMMAND);
    if (key.exitCode !== 0) throw failure("token", vm, "could not create the token key", key);
    const ciphertext = encryptSecret("token", vm, key.stdout, token);
    const staged = await exec("token", vm, tokenCommand(ciphertext));
    if (staged.exitCode !== 0) throw failure("token", vm, "could not stage the token", staged);
  }

  async function installTailscale(
    step: BootstrapStep,
    vm: string,
    release: Required<TailscaleRelease>,
  ): Promise<void> {
    const installed = await detached(
      step,
      "tailscale-install",
      vm,
      tailscaleInstallCommand(release),
      TAILSCALE_INSTALL_TIMEOUT_MS,
    );
    if (installed.exitCode !== 0)
      throw failure(step, vm, "tailnet: could not install Tailscale", installed);
  }

  async function checkInstalled(vm: string): Promise<void> {
    checkVm("image", vm);
    if ((await probe("image", vm)) !== "succeeded")
      throw new BootstrapError("image", `${vm}: the runner is not installed.`);
  }

  function checkToken(step: BootstrapStep, token: unknown): asserts token is string {
    if (typeof token !== "string" || !TOKEN.test(token))
      throw new BootstrapError(step, "The enrollment token is not a minted token.");
  }

  async function readAuthKey(
    tailnet: RunnerBootstrapTailnet,
    vm: string,
    tag: string | null,
  ): Promise<string | null> {
    let key: unknown;
    try {
      key = await tailnet.authKey(vm, tag);
    } catch (error) {
      const refusal = keyRefusal(error);
      throw new BootstrapError(
        "tailnet",
        refusal
          ? `tailnet: ${(error as Error).message}`
          : "tailnet: could not read the Tailscale auth key saved on Workspace › Runner VMs.",
        refusal ? { join: refusal } : undefined,
      );
    }
    if (key === null) return null;
    if (typeof key !== "string" || !AUTHKEY.test(key))
      throw new BootstrapError(
        "tailnet",
        "tailnet: the key saved on Workspace › Runner VMs is not a Tailscale auth key (tskey-…).",
      );
    return key;
  }

  async function join(vm: string, authKey: string, tag: string | null): Promise<void> {
    try {
      await runJoin(vm, authKey, tag);
    } catch (error) {
      if (isBootstrapError(error)) error.join ??= "failed";
      throw error;
    }
  }

  async function runJoin(vm: string, authKey: string, tag: string | null): Promise<void> {
    const key = await exec("tailnet", vm, TAILNET_KEY_COMMAND);
    if (key.exitCode !== 0)
      throw failure("tailnet", vm, "tailnet: could not create the auth key key", key);
    const ciphertext = encryptSecret("tailnet", vm, key.stdout, authKey);
    const joined = await detached(
      "tailnet",
      "tailnet-join",
      vm,
      joinCommand(vm, ciphertext, tag),
      TAILSCALE_JOIN_TIMEOUT_MS,
      authKey,
    );
    if (joined.exitCode === 0) return;
    const refused = classifyJoinFailure(joined.stderr);
    if (refused)
      throw new BootstrapError("tailnet", `${vm}: ${JOIN_FAILURE[refused]}`, { join: refused });
    throw failure("tailnet", vm, "tailnet: tailscale up failed", joined, authKey);
  }

  return {
    runnerVersion: pinned.runnerVersion,
    installKey: installKey(pinned),
    async startInstall(vm, token) {
      checkVm("install", vm);
      checkToken("install", token);
      const status = await probe("install", vm);
      if (status !== "failed") return status;
      const stage = await exec("install", vm, stageCommand(pinned));
      if (stage.exitCode !== 0) throw failure("install", vm, "could not stage the install", stage);
      await stageToken(vm, token);
      const start = await exec("install", vm, START_INSTALL_COMMAND);
      if (start.exitCode !== 0) throw failure("install", vm, "could not start the install", start);
      return "started";
    },

    async installStatus(vm, mode) {
      checkVm("status", vm);
      return probe("status", vm, mode !== "status-only");
    },

    async installFailure(vm, token) {
      checkVm("status", vm);
      const result = await exec("status", vm, INSTALL_LOG_COMMAND);
      if (result.exitCode !== 0)
        throw failure("status", vm, "could not read the install log", result, token);
      const output = result.stdout.replace(
        /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
        "[redacted]",
      );
      return logTail(output, token) || null;
    },

    async stageToken(vm, token) {
      checkVm("token", vm);
      checkToken("token", token);
      await stageToken(vm, token);
    },

    async joinTailnet(vm) {
      checkVm("tailnet", vm);
      const tailnet = options.tailnet;
      if (tailnet === undefined || pinned.tailscale === null) return "skipped";
      const tag = (await tailnet.previewTag?.(vm)) ?? null;
      if (tag && !/^tag:[a-z][a-z0-9-]{0,62}$/.test(tag))
        throw new BootstrapError("tailnet", "Invalid preview VM tag");
      let authKey: string | null = null;
      if (tailnet.configured === undefined) authKey = await readAuthKey(tailnet, vm, tag);
      if (!(tailnet.configured?.() ?? authKey !== null)) {
        if (tag)
          throw new BootstrapError(
            "tailnet",
            "Create VM needs a Tailscale OAuth client or preauthorized key for previews. Save it on Workspace › Runner VMs.",
          );
        return "skipped";
      }
      const joinKey = async () => {
        authKey ??= await readAuthKey(tailnet, vm, tag);
        if (authKey === null)
          throw new BootstrapError(
            "tailnet",
            "tailnet: the Tailscale key on Workspace › Runner VMs was removed during the join.",
          );
        return authKey;
      };
      const probed = await exec("tailnet", vm, TAILNET_PROBE_COMMAND);
      if (probed.exitCode !== 0)
        throw failure("tailnet", vm, "tailnet: could not read the Tailscale state", probed);
      const state = parseTailnetProbe(probed.stdout);
      if (state.version !== pinned.tailscale.version)
        await installTailscale("tailnet", vm, pinned.tailscale);
      if (options.provider.id === "exe-dev") {
        const resolver = await detached(
          "tailnet",
          "resolved-setup",
          vm,
          RESOLVED_SETUP_COMMAND,
          RESOLVED_SETUP_TIMEOUT_MS,
        );
        if (resolver.exitCode !== 0)
          throw failure("tailnet", vm, "tailnet: could not set up systemd-resolved", resolver);
      }
      let result: JoinTailnetResult = "member";
      if (state.backend !== "Running") {
        const started = await detached(
          "tailnet",
          "tailscaled-start",
          vm,
          TAILSCALED_START_COMMAND,
          TAILSCALED_START_TIMEOUT_MS,
          authKey ?? undefined,
        );
        if (started.exitCode !== 0)
          throw failure(
            "tailnet",
            vm,
            "tailnet: tailscaled did not start",
            started,
            authKey ?? undefined,
          );
        if (parseTailscaleStatus(started.stdout) !== "Running") {
          await join(vm, await joinKey(), tag);
          result = "joined";
        }
      }
      const reached = await detached(
        "tailnet",
        "tailnet-reach",
        vm,
        reachCommand(pinned.controlPlaneUrl, pinned.serverCa),
        TAILNET_REACH_TIMEOUT_MS,
      );
      if (reached.exitCode !== 0)
        throw failure("tailnet", vm, "tailnet: the VM cannot reach this Paws", reached);
      const resolved = await exec("tailnet", vm, resolveCommand(pinned.controlPlaneUrl));
      if (resolved.exitCode !== 0)
        throw failure("tailnet", vm, "tailnet: the VM cannot resolve *.localhost names", resolved);
      return result;
    },

    async enroll(vm) {
      checkVm("enroll", vm);
      const stage = await exec("enroll", vm, stageCommand(pinned));
      if (stage.exitCode !== 0) throw failure("enroll", vm, "could not stage the config", stage);
      const result = await detached("enroll", "enroll", vm, enrollCommand(vm), ENROLL_TIMEOUT_MS);
      if (result.exitCode !== 0) throw failure("enroll", vm, "enrollment failed", result);
      const line =
        result.stdout
          .trim()
          .split("\n")
          .findLast((entry) => entry.trimStart().startsWith("{")) ?? "";
      let parsed: z.infer<typeof Enrolled>;
      try {
        parsed = Enrolled.parse(JSON.parse(line));
      } catch (error) {
        throw new BootstrapError("enroll", `${vm}: enrollment printed no paired runner.`, {
          cause: error,
        });
      }
      return { runnerId: parsed.runnerId, workspaceId: parsed.workspaceId };
    },

    async startRunner(vm, mode) {
      checkVm("start", vm);
      if (mode === "issue-vm") {
        const marker = await exec(
          "issue-vm-marker",
          vm,
          `sudo install -D -o root -g root -m 0644 /dev/null ${ISSUE_VM_MARKER} && sudo test -f ${ISSUE_VM_MARKER}`,
        );
        if (marker.exitCode !== 0)
          throw failure("issue-vm-marker", vm, `could not create ${ISSUE_VM_MARKER}`, marker);
        const step = "account-homes-tmpfs";
        const mounted = await exec(step, vm, ACCOUNT_HOMES_TMPFS_COMMAND);
        if (mounted.exitCode !== 0)
          throw failure(step, vm, "could not mount the agent account homes tmpfs", mounted);
        await enableIssueSwap(vm, (command) => exec("swap-file", vm, command));
        const credentials = await exec("credential-store", vm, CREDENTIAL_STORE_COMMAND);
        if (credentials.exitCode !== 0)
          throw failure(
            "credential-store",
            vm,
            "could not prepare the runner credential store",
            credentials,
          );
      }
      const result = await detached(
        "start",
        "runner-start",
        vm,
        START_RUNNER_COMMAND,
        START_TIMEOUT_MS,
      );
      if (result.exitCode !== 0)
        throw failure("start", vm, "could not start the runner service", result);
    },

    async resetIdentity(vm) {
      checkVm("reset", vm);
      const result = await detached(
        "reset",
        "runner-reset",
        vm,
        RESET_IDENTITY_COMMAND,
        RESET_TIMEOUT_MS,
      );
      if (result.exitCode !== 0)
        throw failure("reset", vm, "could not remove the runner identity", result);
    },

    async installAgents(vm, requests, budgetMs, check) {
      await checkInstalled(vm);
      for (let at = 0; at < requests.length; at += AGENT_REQUEST_PART) {
        const part = requests.slice(at, at + AGENT_REQUEST_PART);
        const staged = await exec("image", vm, stageAgentsCommand(part, at === 0));
        if (staged.exitCode !== 0) throw failure("image", vm, "could not stage the agents", staged);
      }
      const installed = await detached(
        "image",
        "agents-install",
        vm,
        INSTALL_AGENTS_COMMAND,
        budgetMs,
        undefined,
        check,
      );
      if (installed.exitCode !== 0)
        throw failure("image", vm, "could not install the agents", installed);
    },

    async sealImage(vm) {
      await checkInstalled(vm);
      if (pinned.tailscale !== null) await installTailscale("image", vm, pinned.tailscale);
      const sealed = await exec("image", vm, SEAL_IMAGE_COMMAND);
      if (sealed.exitCode !== 0)
        throw failure("image", vm, "could not clear the VM for an image", sealed);
    },

    async checkImage(vm) {
      await checkInstalled(vm);
      const checked = await detached(
        "image",
        "image-check",
        vm,
        CHECK_IMAGE_COMMAND,
        IMAGE_TIMEOUT_MS,
      );
      if (checked.exitCode !== 0)
        throw failure("image", vm, "the VM from the image is not usable", checked);
    },
  };
}

type Pinned = {
  runnerVersion: string;
  installer: string;
  mise: Required<MiseRelease>;
  tailscale: Required<TailscaleRelease> | null;
  controlPlaneUrl: string;
  serverCa: string | null;
  config: string;
  configSha256: string;
};

function validate(options: RunnerBootstrapOptions): Pinned {
  const refuse = (message: string): never => {
    throw new BootstrapError("config", message);
  };
  if (typeof options.runnerVersion !== "string" || !SEMVER.test(options.runnerVersion))
    refuse("The runner version must be an exact release like 1.2.3.");
  const mise = options.mise;
  if (
    mise === null ||
    typeof mise !== "object" ||
    typeof mise.version !== "string" ||
    !SEMVER.test(mise.version) ||
    typeof mise.sha256 !== "string" ||
    !SHA256.test(mise.sha256)
  )
    refuse("The mise release must be pinned to an exact version and a lowercase SHA-256.");
  const platform = mise.platform ?? "linux-x64";
  if (platform !== "linux-x64" && platform !== "linux-arm64")
    refuse("The mise platform must be linux-x64 or linux-arm64.");
  if (
    typeof options.installer !== "string" ||
    !options.installer.startsWith("#!") ||
    options.installer.includes("\0") ||
    Buffer.byteLength(options.installer) > MAX_INSTALLER_BYTES
  )
    refuse("The runner installer must be the install.sh script.");
  const runnerApiUrl = origin(options.runnerApiUrl) ?? refuse("The runner API URL must be https.");
  const controlPlaneUrl =
    origin(options.controlPlaneUrl) ?? refuse("The control plane URL must be https.");
  const serverCa = options.serverCa;
  if (
    serverCa !== null &&
    (typeof serverCa !== "string" ||
      !serverCa.includes("-----BEGIN CERTIFICATE-----") ||
      serverCa.length > MAX_CA_BYTES)
  )
    refuse("The server CA must be a PEM certificate.");
  let tailscale: Required<TailscaleRelease> | null = null;
  if (options.tailnet !== undefined) {
    const release = options.tailnet?.release;
    if (
      release === null ||
      typeof release !== "object" ||
      typeof release.version !== "string" ||
      !SEMVER.test(release.version) ||
      typeof release.sha256 !== "string" ||
      !SHA256.test(release.sha256) ||
      typeof options.tailnet.authKey !== "function"
    )
      refuse("The Tailscale release must be pinned to an exact version and a lowercase SHA-256.");
    const arch = release.platform ?? "amd64";
    if (arch !== "amd64" && arch !== "arm64")
      refuse("The Tailscale platform must be amd64 or arm64.");
    tailscale = { version: release.version, sha256: release.sha256, platform: arch };
  }
  const config = JSON.stringify({
    controlPlaneUrl,
    runnerApiUrl,
    ...(serverCa !== null ? { serverCa } : {}),
  });
  return {
    runnerVersion: options.runnerVersion,
    installer: options.installer,
    mise: { version: mise.version, sha256: mise.sha256, platform },
    tailscale,
    controlPlaneUrl,
    serverCa,
    config,
    configSha256: createHash("sha256").update(`${config}\n`).digest("hex"),
  };
}

function installKey(pinned: Pinned): string {
  const { runnerVersion, installer, mise, tailscale, config } = pinned;
  return createHash("sha256")
    .update(JSON.stringify([runnerVersion, installer, mise, tailscale, config]))
    .digest("hex");
}

function origin(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.origin : null;
  } catch (caughtError1) {
    journalCaught(caughtError1, "bootstrap.origin", null);
    return null;
  }
}

function checkVm(step: BootstrapStep, vm: unknown): asserts vm is string {
  if (!isVmName(vm)) throw new BootstrapError(step, "The VM name is not valid.");
}

const JOIN_FAILURE = {
  rejected:
    "tailnet: Tailscale refused the key from Workspace › Runner VMs: it is expired or revoked. Save an OAuth client (or a new reusable, pre-approved key tagged tag:paws-runner) there, then retry.",
  unapproved:
    "tailnet: the VM is waiting for approval in the Tailscale admin console. Approve it there, or save a pre-approved key on Workspace › Runner VMs, then retry.",
} as const;

/* Security: Only a refusal built by Paws' own key source names a join outcome; its message holds no key. */
function keyRefusal(error: unknown): TailnetJoinFailure | null {
  const join = (error as { name?: unknown; join?: unknown } | null)?.join;
  return error instanceof Error &&
    error.name === "TailnetKeyError" &&
    (join === "rejected" || join === "failed")
    ? join
    : null;
}

function classifyJoinFailure(output: string): keyof typeof JOIN_FAILURE | null {
  if (/invalid key|does not exist|expired/i.test(output)) return "rejected";
  if (/not yet approved/i.test(output)) return "unapproved";
  return null;
}

function failure(
  step: BootstrapStep,
  vm: string,
  what: string,
  result: VmExecResult,
  secret?: string,
): BootstrapError {
  const detail = logTail(result.stderr, secret);
  return new BootstrapError(
    step,
    `${vm}: ${what} (exit ${result.exitCode})${detail ? `: ${detail}` : "."}`,
  );
}

type DetachedStep =
  | "resolved-setup"
  | "tailscale-install"
  | "tailscaled-start"
  | "tailnet-join"
  | "tailnet-reach"
  | "enroll"
  | "agents-install"
  | "image-check"
  | "runner-start"
  | "runner-reset";

function detachedPaths(name: DetachedStep) {
  const base = `${BOOTSTRAP_LOG_DIR}/${name}`;
  return { log: `${base}.log`, exit: `${base}.exit`, pid: `${base}.pid` };
}

/* Why: Stop an earlier run of the step that is still going, then start `script` as root in its
 * own session (so `kill -TERM "-<pid>"` ends its whole process group; dash's `kill` takes no
 * `--`), with its output in `<step>.log` and its status written to `<step>.exit` when it ends.
 * Prints the process id. Nothing waits for the script, so the call returns at once.
 */
function detachCommand(name: DetachedStep, script: string): string {
  const { log, exit, pid } = detachedPaths(name);
  const run = [
    `sh -c ${shellQuote(script)}`,
    "code=$?",
    `printf '%s\\n' "$code" > ${exit}.tmp && mv ${exit}.tmp ${exit}`,
  ].join("; ");
  return `sudo sh -c ${shellQuote(
    [
      `install -d -o root -g root -m 0700 ${BOOTSTRAP_LOG_DIR} || exit 1`,
      `if [ -s ${pid} ] && [ ! -e ${exit} ]; then kill -TERM "-$(cat ${pid})" 2>/dev/null || true; fi`,
      `rm -f ${log} ${exit} ${exit}.tmp ${pid}`,
      `setsid nohup sh -c ${shellQuote(run)} > ${log} 2>&1 < /dev/null & echo $! > ${pid}`,
      `cat ${pid}`,
    ].join("; "),
  )}`;
}

function pollCommand(name: DetachedStep): string {
  const { log, exit, pid } = detachedPaths(name);
  return `sudo sh -c ${shellQuote(
    [
      `if [ -s ${exit} ]; then printf 'exited %s\\n' "$(cat ${exit})"`,
      `elif [ -s ${pid} ] && ps -o stat= -p "$(cat ${pid})" 2>/dev/null | grep -q '^[^Z]'; then echo running; exit 0`,
      "else echo lost; fi",
      `tail -c ${LOG_TAIL_BYTES} ${log} 2>/dev/null || true`,
    ].join("; "),
  )}`;
}

function stopCommand(name: DetachedStep): string {
  const { log, pid } = detachedPaths(name);
  return `sudo sh -c ${shellQuote(
    [
      `if [ -s ${pid} ]; then kill -TERM "-$(cat ${pid})" 2>/dev/null || true; fi`,
      `tail -c 2000 ${log} 2>/dev/null || true`,
    ].join("; "),
  )}`;
}

function logTail(output: string, secret?: string): string {
  return (secret ? output.replaceAll(secret, "[redacted]") : output).trim().slice(-300);
}

const INSTALL_LOG_COMMAND = `sudo journalctl --unit=${BOOTSTRAP_UNIT} --output=cat --lines=30 --no-pager`;

const PROBE_COMMAND = `sudo sh -c ${shellQuote(
  [
    `systemctl show --property=LoadState,ActiveState,SubState,Result ${BOOTSTRAP_UNIT} 2>/dev/null`,
    `printf 'Version=%s\\n' "$(dpkg-query -W -f='\${db:Status-Status} \${Version}' paws-runner 2>/dev/null)"`,
    `printf 'Config=%s\\n' "$(sha256sum ${RUNNER_CONFIG_PATH} 2>/dev/null | cut -d' ' -f1)"`,
    `printf 'Mise=%s\\n' "$(sha256sum ${BOOTSTRAP_MISE_PATH} 2>/dev/null | cut -d' ' -f1)"`,
    `printf 'Error=%s\\n' "$(head -c 400 ${BOOTSTRAP_STAGE_DIR}/${INSTALL_ERROR_FILE} 2>/dev/null)"`,
  ].join("; "),
)}`;

/* Why: Stop a finished or failed earlier unit so the transient name is free, then start the
 * install.
 */
const START_INSTALL_COMMAND = [
  `sudo systemctl stop ${BOOTSTRAP_UNIT} 2>/dev/null || true`,
  `sudo systemctl reset-failed ${BOOTSTRAP_UNIT} 2>/dev/null || true`,
  `sudo systemd-run --unit=${BOOTSTRAP_UNIT} --description='Paws runner bootstrap' --property=RemainAfterExit=yes /bin/sh ${BOOTSTRAP_STAGE_DIR}/run.sh`,
].join("; ");

// Why: Providers limit one command to 64 KiB, and the request file may hold almost as much.
const AGENT_REQUEST_PART = 32 * 1024;
const AGENT_REQUESTS_FILE = `${BOOTSTRAP_STAGE_DIR}/agent-requests.json`;

function stageAgentsCommand(part: string, first: boolean): string {
  const write = `umask 077; cat ${first ? ">" : ">>"} ${AGENT_REQUESTS_FILE}`;
  return `printf '%s' ${shellQuote(part)} | sudo sh -c ${shellQuote(write)}`;
}

/* Why: The runner's own installer checks and installs the agents, as it does after a heartbeat.
 * The request file stays in the image, because without it the installer removes them again.
 */
const INSTALL_AGENTS_COMMAND = [
  "set -eu",
  `state=${RUNNER_STATE_DIR}`,
  'install -d -o paws-runner -g paws-runner -m 0700 "$state"',
  `install -o paws-runner -g paws-runner -m 0600 ${AGENT_REQUESTS_FILE} "$state/agent-requests.next"`,
  'mv -f "$state/agent-requests.next" "$state/agent-requests.json"',
  "systemctl start paws-runner-agents.service",
  `/usr/bin/python3 -I - "$state/agent-requests.json" /var/lib/paws-runner-agents/status.json <<'EOF'`,
  "import json, sys",
  "wanted, status = (json.load(open(path)) for path in sys.argv[1:])",
  'for request in wanted["requests"]:',
  '    done = (status["agents"].get(request["agent"]) or {}).get("request") or {}',
  '    if done.get("id") != request["id"] or done.get("status") != "installed":',
  "        sys.exit(f\"{request['agent']} {request['version']}: {done.get('error') or 'it is not installed'}\")",
  "EOF",
].join("\n");

// Security: VMs made from the image must not share a tailnet node key or see a staged secret.
const SEAL_IMAGE_COMMAND = `sudo sh -c ${shellQuote(
  [
    "set -eu",
    `if systemctl is-enabled --quiet ${RUNNER_SERVICE} 2>/dev/null || [ -e ${ISSUE_VM_MARKER} ]; then echo "the runner on this VM is enrolled" >&2; exit 3; fi`,
    `systemctl stop ${TAILSCALED_SERVICE} 2>/dev/null || true`,
    `systemctl stop ${BOOTSTRAP_UNIT} 2>/dev/null || true`,
    "rm -rf /run/paws-runner/agent/*.secrets",
    "rm -rf /var/lib/tailscale",
    "install -d -o root -g root -m 0700 /var/lib/tailscale",
    `rm -rf ${BOOTSTRAP_STAGE_DIR} ${BOOTSTRAP_LOG_DIR}`,
    "rm -rf /var/lib/apt/lists/*",
  ].join("\n"),
)}`;

const CHECK_IMAGE_COMMAND = `sudo sh -c ${shellQuote(
  [
    "set -eu",
    "userns=/etc/sysctl.d/60-paws-runner-userns.conf",
    'if [ -f "$userns" ]; then sysctl -q --load="$userns"; fi',
    "tries=0",
    `until detail=$(runuser -u paws-agent -- docker --host unix://${AGENT_DOCKER_SOCKET} info 2>&1 >/dev/null); do`,
    "  tries=$((tries + 1))",
    `  if [ "$tries" -ge 60 ]; then`,
    `    unit=$(systemctl --user --machine=paws-agent@ show --property=ActiveState,Result,NRestarts --value paws-agent-docker.service 2>&1 | tr '\\n' ' ')`,
    "    linger=no; [ -e /var/lib/systemd/linger/paws-agent ] && linger=yes",
    `    last=$(journalctl _SYSTEMD_USER_UNIT=paws-agent-docker.service _UID="$(id -u paws-agent)" --output=cat --lines=3 --no-pager 2>/dev/null | tr '\\n' ' ' | tail -c 160)`,
    `    printf 'Docker for agent jobs is not working: paws-agent-docker.service is %s(linger %s); last log: %s\\n' "$unit" "$linger" "\${last:-none}" >&2`,
    "    exit 4",
    "  fi",
    "  sleep 1",
    "done",
  ].join("\n"),
)}`;

// Security: Swap may hold credentials from tmpfs, so use a fresh zram device without disk backing.
export const ISSUE_SWAP_COMMAND = `sudo sh -c ${shellQuote(`set -eu
active=$(swapon --show --noheadings --output NAME)
[ -z "$active" ] || exit 0
control=/sys/class/zram-control
if [ ! -r "$control/hot_add" ]; then
  modprobe zram num_devices=0 || exit 0
fi
[ -r "$control/hot_add" ] || exit 0
id=$(cat "$control/hot_add")
case "$id" in ""|*[!0-9]*) exit 1;; esac
device=/dev/zram$id
trap 'echo "$id" > "$control/hot_remove"' EXIT
[ -b "$device" ]
echo 4294967296 > "/sys/block/zram$id/disksize"
mkswap "$device"
swapon "$device"
trap - EXIT`)}`;

export async function enableIssueSwap(
  vm: string,
  exec: (command: string) => Promise<{ exitCode: number }>,
) {
  try {
    const result = await exec(ISSUE_SWAP_COMMAND);
    if (result.exitCode !== 0) throw new Error(`${vm} zram setup exited ${result.exitCode}`);
  } catch (error) {
    journalCaught(error, "bootstrap.swap-file", null);
  }
}

export const ACCOUNT_HOMES_TMPFS_COMMAND = `sudo sh -c ${shellQuote(
  [
    "set -eu",
    "homes=/var/lib/paws-agent/.paws-accounts",
    "uid=$(id -u paws-runner)",
    "gid=$(id -g paws-agent)",
    '[ ! -L "$homes" ]',
    'mkdir -p "$homes"',
    'entry="tmpfs $homes tmpfs nosuid,nodev,size=256m,mode=0770,uid=$uid,gid=$gid 0 0"',
    'if ! grep -Fxq -- "$entry" /etc/fstab; then',
    "  cp -p /etc/fstab /etc/fstab.paws-backup",
    "  next=$(mktemp /etc/fstab.XXXXXX)",
    `  trap 'rm -f "$next"' EXIT`,
    `  awk -v homes="$homes" '$2 != homes' /etc/fstab > "$next"`,
    `  printf '%s\\n' "$entry" >> "$next"`,
    '  chmod 0644 "$next"',
    '  sync "$next"',
    '  mv -f "$next" /etc/fstab',
    '  if mountpoint -q -- "$homes"; then mount -o remount -- "$homes"; fi',
    "fi",
    'if ! mountpoint -q -- "$homes"; then mount -- "$homes"; fi',
    'findmnt -rn --mountpoint "$homes" --types tmpfs >/dev/null',
    '[ "$(stat -c %u:%g:%a -- "$homes")" = "$uid:$gid:770" ]',
  ].join("\n"),
)}`;
const START_RUNNER_COMMAND = `sudo systemctl enable --now ${RUNNER_SERVICE}`;
const CREDENTIAL_STORE_COMMAND = [
  "sudo install -d -m 0700 -o paws-runner -g paws-runner /run/paws-runner/credentials",
  `sudo install -d -m 0755 /etc/systemd/system/${RUNNER_SERVICE}.d`,
  `printf '%s\\n' '[Service]' 'RuntimeDirectory=paws-runner/credentials' 'RuntimeDirectoryMode=0700' 'RuntimeDirectoryPreserve=no' | sudo tee /etc/systemd/system/${RUNNER_SERVICE}.d/credentials.conf >/dev/null`,
].join(" && ");

const RESET_IDENTITY_COMMAND = [
  `sudo systemctl stop ${RUNNER_SERVICE}`,
  `sudo rm -rf ${RUNNER_STATE_DIR}/identity ${RUNNER_STATE_DIR}/commands.db ${RUNNER_STATE_DIR}/commands.db-wal ${RUNNER_STATE_DIR}/commands.db-shm`,
].join(" && ");

function enrollCommand(vm: string): string {
  return [
    `sudo ${RUNNER_BINARY} runner enroll --config ${RUNNER_CONFIG_PATH} --name ${shellQuote(vm)} --token-file ${BOOTSTRAP_TOKEN_FILE}`,
    "code=$?",
    `sudo rm -f ${BOOTSTRAP_TOKEN_FILE}`,
    'exit "$code"',
  ].join("; ");
}

function keyCommand(key: string, ...stale: string[]): string {
  return [
    `sudo install -d -o root -g root -m 0700 ${BOOTSTRAP_STAGE_DIR}`,
    `sudo rm -f ${[key, ...stale].join(" ")}`,
    `sudo sh -c ${shellQuote(`umask 077 && openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:${MIN_TOKEN_KEY_BITS} -out ${key} 2>/dev/null`)}`,
    `sudo openssl pkey -in ${key} -pubout`,
  ].join(" && ");
}

const TOKEN_KEY_COMMAND = keyCommand(BOOTSTRAP_TOKEN_KEY);

const TAILNET_KEY_COMMAND = keyCommand(BOOTSTRAP_TAILNET_KEY, BOOTSTRAP_AUTHKEY_FILE);

const OAEP =
  "-pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256";

function decryptInto(key: string, file: string, ciphertext: string): string {
  const part = `${file}.part`;
  const script = `set -o pipefail; umask 077; rm -f ${part} && base64 -d | openssl pkeyutl -decrypt -inkey ${key} ${OAEP} > ${part} && mv -f ${part} ${file}`;
  return `printf '%s' ${shellQuote(ciphertext)} | sudo bash -c ${shellQuote(script)}`;
}

function tokenCommand(ciphertext: string): string {
  return [
    decryptInto(BOOTSTRAP_TOKEN_KEY, BOOTSTRAP_TOKEN_FILE, ciphertext),
    `sudo rm -f ${BOOTSTRAP_TOKEN_KEY}`,
    `sudo test -s ${BOOTSTRAP_TOKEN_FILE}`,
  ].join(" && ");
}

function joinCommand(vm: string, ciphertext: string, tag: string | null): string {
  return [
    [
      decryptInto(BOOTSTRAP_TAILNET_KEY, BOOTSTRAP_AUTHKEY_FILE, ciphertext),
      `sudo rm -f ${BOOTSTRAP_TAILNET_KEY}`,
      `sudo test -s ${BOOTSTRAP_AUTHKEY_FILE}`,
      `sudo ${TAILSCALE_BINARY} up --auth-key=file:${BOOTSTRAP_AUTHKEY_FILE} --hostname=${shellQuote(vm)}${tag ? " --advertise-tags=" + tag : ""} --timeout=120s`,
    ].join(" && "),
    "code=$?",
    `sudo rm -f ${BOOTSTRAP_AUTHKEY_FILE} ${BOOTSTRAP_TAILNET_KEY}`,
    'exit "$code"',
  ].join("; ");
}

const TAILNET_PROBE_COMMAND = `sudo sh -c ${shellQuote(
  [
    `printf 'Version=%s\\n' "$(${TAILSCALE_BINARY} version 2>/dev/null | head -n 1)"`,
    `${TAILSCALE_BINARY} status --json --peers=false 2>/dev/null || true`,
  ].join("; "),
)}`;

type TailnetProbe = { version: string; backend: string };

function parseTailnetProbe(stdout: string): TailnetProbe {
  const newline = stdout.indexOf("\n");
  const first = newline === -1 ? stdout : stdout.slice(0, newline);
  const version = first.startsWith("Version=") ? first.slice("Version=".length).trim() : "";
  return {
    version,
    backend: parseTailscaleStatus(newline === -1 ? "" : stdout.slice(newline + 1)),
  };
}

function parseTailscaleStatus(json: string): string {
  try {
    const status: unknown = JSON.parse(json);
    const state = (status as { BackendState?: unknown } | null)?.BackendState;
    if (typeof state === "string") return state;
  } catch (caughtError2) {
    journalCaught(caughtError2, "bootstrap.parseTailscaleStatus.parse", null);
  }
  return "";
}

const TAILSCALED_START_COMMAND = `sudo sh -c ${shellQuote(
  [
    `systemctl enable --now ${TAILSCALED_SERVICE} >/dev/null 2>&1`,
    "i=0",
    `until out=$(${TAILSCALE_BINARY} status --json --peers=false 2>/dev/null); do i=$((i+1)); if [ "$i" -ge 15 ]; then { journalctl -u ${TAILSCALED_SERVICE} --no-pager --lines=3 --output=cat; systemctl status ${TAILSCALED_SERVICE} --no-pager --lines=0 | head -n 3; } >&2 2>&1; exit 4; fi; sleep 2; done`,
    `printf '%s\\n' "$out"`,
  ].join("; "),
)}`;

function tailscaleInstallCommand(release: Required<TailscaleRelease>): string {
  const { version, sha256, platform } = release;
  const name = `tailscale_${version}_${platform}`;
  const url = `https://pkgs.tailscale.com/stable/${name}.tgz`;
  const script = [
    "set -eu",
    `tgz=$(mktemp); dir=$(mktemp -d); trap 'rm -rf "$tgz" "$dir"' EXIT`,
    `curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 1 -o "$tgz" ${shellQuote(url)}`,
    `printf '%s  %s\\n' ${shellQuote(sha256)} "$tgz" | sha256sum --strict --check -`,
    `tar -xzf "$tgz" -C "$dir" --strip-components=1 ${name}/tailscale ${name}/tailscaled ${name}/systemd/tailscaled.service ${name}/systemd/tailscaled.defaults`,
    `install -o root -g root -m 0755 "$dir/tailscaled" ${TAILSCALED_BINARY}`,
    `install -o root -g root -m 0755 "$dir/tailscale" ${TAILSCALE_BINARY}`,
    `install -o root -g root -m 0644 "$dir/systemd/tailscaled.service" /etc/systemd/system/${TAILSCALED_SERVICE}`,
    `[ -e /etc/default/tailscaled ] || install -o root -g root -m 0644 "$dir/systemd/tailscaled.defaults" /etc/default/tailscaled`,
    "systemctl daemon-reload",
    `systemctl enable ${TAILSCALED_SERVICE}`,
    `systemctl restart ${TAILSCALED_SERVICE}`,
  ].join("\n");
  return `sudo sh -c ${shellQuote(script)}`;
}

const RESOLVED_SETUP_COMMAND = `sudo sh -c ${shellQuote(
  [
    "set -eu",
    "changed=0",
    `conf=$(printf '[Resolve]\\nDNS=%s\\n' ${EXE_DEV_RESOLVER})`,
    `if [ "$(cat ${RESOLVED_UPSTREAM_CONF} 2>/dev/null)" != "$conf" ]; then install -d -o root -g root -m 0755 /etc/systemd/resolved.conf.d; printf '%s\\n' "$conf" > ${RESOLVED_UPSTREAM_CONF}; chmod 0644 ${RESOLVED_UPSTREAM_CONF}; changed=1; fi`,
    `if ! dpkg-query -W -f='\${db:Status-Status}' systemd-resolved 2>/dev/null | grep -qx installed; then
  DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y ${APT_DPKG_OPTIONS} systemd-resolved
  changed=1
fi`,
    "systemctl enable --now systemd-resolved.service",
    `if [ "$(readlink /etc/resolv.conf)" != ../run/systemd/resolve/stub-resolv.conf ]; then ln -sfn ../run/systemd/resolve/stub-resolv.conf /etc/resolv.conf; changed=1; fi`,
    `if [ "$changed" = 1 ]; then systemctl restart systemd-resolved.service; if systemctl is-active --quiet ${TAILSCALED_SERVICE}; then systemctl restart ${TAILSCALED_SERVICE}; fi; fi`,
  ].join("\n"),
)}`;

function resolveCommand(controlPlaneUrl: string): string {
  const host = new URL(controlPlaneUrl).hostname;
  return `sh -c ${shellQuote(
    [
      `for name in github.com ${shellQuote(host)}; do timeout 5 getent hosts "$name" >/dev/null 2>&1 || { echo "cannot resolve $name" >&2; exit 2; }; done`,
      "addr=$(timeout 5 getent hosts probe.localhost 2>/dev/null | head -n 1 | cut -d' ' -f1)",
      `case "$addr" in 127.*|::1) ;; *) echo "probe.localhost resolved to \${addr:-nothing}, not loopback" >&2; exit 3 ;; esac`,
    ].join("; "),
  )}`;
}

function reachCommand(controlPlaneUrl: string, serverCa: string | null): string {
  const url = new URL(controlPlaneUrl);
  const health = `${url.origin}/health`;
  const trust = serverCa === null ? "" : '--cacert "$ca" ';
  return [
    `host=${shellQuote(url.hostname)}`,
    `url=${shellQuote(health)}`,
    `body=$(mktemp)`,
    ...(serverCa === null
      ? [`trap 'rm -f "$body"' EXIT`]
      : [
          `ca=$(mktemp)`,
          `trap 'rm -f "$body" "$ca"' EXIT`,
          `printf '%s\\n' ${shellQuote(serverCa)} > "$ca"`,
        ]),
    "i=0",
    `until getent hosts "$host" >/dev/null 2>&1 && curl --proto '=https' --tlsv1.2 ${trust}-sS --max-time 5 -o "$body" "$url" 2>/dev/null && grep -q '"service":"paws"' "$body"; do i=$((i+1)); if [ "$i" -ge 30 ]; then if getent hosts "$host" >/dev/null 2>&1; then echo "$url did not answer" >&2; exit 3; fi; echo "cannot resolve $host" >&2; exit 2; fi; sleep 2; done`,
  ].join("; ");
}

function encryptSecret(
  step: "token" | "tailnet",
  vm: string,
  stdout: string,
  secret: string,
): string {
  const pem = /-----BEGIN PUBLIC KEY-----[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----/.exec(
    stdout,
  )?.[0];
  const what = step === "token" ? "the token key" : "tailnet: the auth key key";
  let key: ReturnType<typeof createPublicKey>;
  try {
    if (pem === undefined) throw new Error("no PEM public key");
    key = createPublicKey(pem);
  } catch (error) {
    throw new BootstrapError(step, `${vm}: ${what} is not a public key.`, {
      cause: error,
    });
  }
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (key.asymmetricKeyType !== "rsa" || bits < MIN_TOKEN_KEY_BITS)
    throw new BootstrapError(
      step,
      `${vm}: ${what} must be RSA of at least ${MIN_TOKEN_KEY_BITS} bits.`,
    );
  return publicEncrypt(
    { key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(secret, "utf8"),
  ).toString("base64");
}

function runScript(pinned: Pinned): string {
  const { version, sha256, platform } = pinned.mise;
  const url = `https://github.com/jdx/mise/releases/download/v${version}/mise-v${version}-${platform}`;
  const docker = `--host unix://${AGENT_DOCKER_SOCKET}`;
  return [
    "#!/bin/sh",
    "set -eu",
    "DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true",
    `stage=${BOOTSTRAP_STAGE_DIR}`,
    `rm -f "$stage/${INSTALL_ERROR_FILE}"`,
    `fail() { printf '%s\\n' "$1" | tr '\\n' ' ' > "$stage/${INSTALL_ERROR_FILE}"; printf '%s\\n' "$1" >&2; exit 1; }`,
    "if ! command -v dockerd >/dev/null 2>&1; then",
    "  export DEBIAN_FRONTEND=noninteractive",
    `  { apt-get update && apt-get install -y ${APT_DPKG_OPTIONS} docker.io; } || fail 'Could not install Docker Engine (the docker.io package), which agent jobs on this runner need.'`,
    "fi",
    "if ! docker compose version >/dev/null 2>&1; then",
    "  export DEBIAN_FRONTEND=noninteractive",
    "  apt-get update || true",
    `  apt-get install -y ${APT_DPKG_OPTIONS} docker-compose-v2 ||`,
    `    apt-get install -y ${APT_DPKG_OPTIONS} docker-compose || true`,
    "  if ! docker compose version >/dev/null 2>&1; then",
    "    echo 'docker compose is not available on this distribution; agent jobs that need it will fail'",
    "  fi",
    "fi",
    `if [ -f /var/lib/paws-runner-install/image-installed ] && [ "$(dpkg-query -W -f='\${db:Status-Status} \${Version}' paws-runner 2>/dev/null)" = 'installed ${pinned.runnerVersion}' ]; then`,
    "  /usr/bin/python3 -I -B /usr/lib/paws-runner-package/deb-control.py prepare-vm",
    "else",
    'installer_log=$(mktemp "$stage/installer.XXXXXX")',
    `trap 'rm -f "$installer_log"' EXIT`,
    `installer_output() { awk -v file="${BOOTSTRAP_TOKEN_FILE}" 'BEGIN { if (getline token < file > 0) close(file) } { if (token ~ /^[A-Za-z0-9_-]+$/) gsub(token, "[redacted]"); print }' "$installer_log"; }`,
    `PAWS_RUNNER_DOCKER_ACCESS=grant sh "$stage/install.sh" --runner ${shellQuote(pinned.runnerVersion)} > "$installer_log" 2>&1 || fail "The runner installer failed: $(installer_output | tail -c 270)"`,
    "installer_output",
    'rm -f "$installer_log"',
    "fi",
    "tries=0",
    `until detail=$(runuser -u paws-agent -- docker ${docker} info 2>&1 >/dev/null); do`,
    "  tries=$((tries + 1))",
    `  [ "$tries" -lt 30 ] || fail "Docker for agent jobs is not working: paws-agent could not reach its rootless Docker daemon at ${AGENT_DOCKER_SOCKET} ($(printf '%s' "$detail" | tail -c 200)). Check journalctl _SYSTEMD_USER_UNIT=paws-agent-docker.service on the VM."`,
    "  sleep 1",
    "done",
    `if [ ! -x ${BOOTSTRAP_MISE_PATH} ] || ! printf '%s  %s\\n' ${shellQuote(sha256)} ${BOOTSTRAP_MISE_PATH} | sha256sum --strict --check --status; then`,
    "mise=$(mktemp)",
    `trap 'rm -f "$mise"' EXIT`,
    `curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 1 -o "$mise" ${shellQuote(url)}`,
    `printf '%s  %s\\n' ${shellQuote(sha256)} "$mise" | sha256sum --strict --check -`,
    `install -o root -g root -m 0755 "$mise" ${BOOTSTRAP_MISE_PATH}`,
    "fi",
    "install -d -o root -g root -m 0755 /etc/paws-runner",
    `install -o root -g paws-runner -m 0640 "$stage/config.json" ${RUNNER_CONFIG_PATH}`,
    "",
  ].join("\n");
}

function stageCommand(pinned: Pinned): string {
  const write = (format: string, content: string, mode: string, name: string) => {
    const file = `${BOOTSTRAP_STAGE_DIR}/${name}`;
    const script = `umask 077; rm -f ${file}.part && cat > ${file}.part && chmod ${mode} ${file}.part && mv -f ${file}.part ${file}`;
    return `printf '${format}' ${shellQuote(content)} | sudo bash -c ${shellQuote(script)}`;
  };
  return [
    `sudo install -d -o root -g root -m 0700 ${BOOTSTRAP_STAGE_DIR}`,
    write("%s", pinned.installer, "0700", "install.sh"),
    write("%s", runScript(pinned), "0700", "run.sh"),
    write("%s\\n", pinned.config, "0600", "config.json"),
    `{ sudo test ! -e ${RUNNER_CONFIG_PATH} || sudo install -o root -g paws-runner -m 0640 ${BOOTSTRAP_STAGE_DIR}/config.json ${RUNNER_CONFIG_PATH}; }`,
  ].join(" && ");
}

type Probe = Record<string, string>;

function parseProbe(stdout: string): Probe {
  const probe: Probe = {};
  for (const line of stdout.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) probe[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return probe;
}

function classify(probe: Probe, pinned: Pinned): InstallStatus {
  const active = probe.ActiveState ?? "inactive";
  const sub = probe.SubState ?? "";
  if (
    active === "activating" ||
    active === "deactivating" ||
    active === "reloading" ||
    (active === "active" && (sub === "running" || sub === "start"))
  )
    return "running";
  if (active === "failed") return "failed";
  const installed =
    probe.Version === `installed ${pinned.runnerVersion}` &&
    probe.Config === pinned.configSha256 &&
    probe.Mise === pinned.mise.sha256;
  return installed ? "succeeded" : "failed";
}
