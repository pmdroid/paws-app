import { journalCaught } from "../journal";
import { constants, createHash, createPublicKey, publicEncrypt } from "node:crypto";
import { z } from "zod";
import { isExeDevVmName, shellQuote } from "./names";
import { isProvisioningError, type ExeDevExecResult, type VmProvider } from "./types";

/**
 * The guest side of VM provisioning: install the Paws runner on an exe.dev VM, write its config,
 * enroll it with a member's single-use token and start the runner service. Every step is
 * idempotent and safe to re-run after a Paws restart. The exe.dev token stays in the client;
 * nothing here sends it to the VM.
 *
 * exe.dev ends an exec after 30 s (HTTP 504), so no call here waits longer than 25 s. A step that
 * can take longer starts detached under `/var/log/paws-bootstrap`, writing `<step>.log`, and short
 * calls poll it for its exit status. A failure carries the end of that log.
 *
 * The enrollment token never appears in a command line. exe.dev runs each command through SSH,
 * so the remote shell's argv holds the whole command and any process on the VM could read it.
 * Instead the VM makes an RSA key pair in its root-only stage directory and prints the public
 * key. Paws sends the token encrypted to that key, and the VM decrypts it through a pipe into the
 * root-owned mode 0600 token file. Only ciphertext crosses a command line.
 *
 * When Paws is reachable only inside a Tailscale tailnet, the `tailnet` step installs a pinned
 * Tailscale release and joins the VM with the saved `tailscale-authkey` key,
 * sent the same way: encrypted to a fresh VM key and decrypted into a root-only file that is
 * removed after `tailscale up`, whatever its outcome.
 */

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
  | "credential-store"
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

/** A pinned mise release: an exact version and the SHA-256 of its binary for `platform`. */
export type MiseRelease = {
  version: string;
  sha256: string;
  /** Defaults to `linux-x64`, the exe.dev VM architecture. */
  platform?: MisePlatform;
};

export type TailscalePlatform = "amd64" | "arm64";

/** A pinned Tailscale static release: an exact version and the SHA-256 of its `.tgz`. */
export type TailscaleRelease = {
  version: string;
  sha256: string;
  /** Defaults to `amd64`, the exe.dev VM architecture. */
  platform?: TailscalePlatform;
};

export type ExeDevBootstrapTailnet = {
  /**
   * Reads the `tailscale-authkey` key at join time. Null skips the
   * `tailnet` step, so a Paws on a public URL provisions as before.
   */
  authKey: () => string | null | Promise<string | null>;
  release: TailscaleRelease;
};

export type ExeDevBootstrapOptions = {
  exeDev: VmProvider;
  /** The exact runner release to install, like `1.4.0`. */
  runnerVersion: string;
  /** The contents of `deploy/linux/install.sh`. */
  installer: string;
  mise: MiseRelease;
  /** Where the runner reaches this Paws' runner API (mTLS listener). */
  runnerApiUrl: string;
  /** This Paws' public origin, where the runner posts its enrollment. */
  controlPlaneUrl: string;
  /** The PEM CA the runner trusts for this Paws, or null when public TLS suffices. */
  serverCa: string | null;
  /** Join the VM to the Paws tailnet before enrollment. Absent skips the `tailnet` step. */
  tailnet?: ExeDevBootstrapTailnet;
  /** How long to wait between polls of a detached step. Defaults to two seconds. */
  pollIntervalMs?: number;
  /** Time for detached step deadlines and the wait between polls; tests pass a fake. */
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

/** `skipped`: no auth key. `joined`: this call joined. `member`: the VM was already on the tailnet. */
export type JoinTailnetResult = "skipped" | "joined" | "member";

export type TailnetJoinFailure = "rejected" | "unapproved" | "failed";

export type TailnetJoinOutcome = "joined" | TailnetJoinFailure;

export type ExeDevBootstrap = {
  readonly runnerVersion?: string;
  /** Stage the installer, mise, config and token, then run the install as a transient unit. */
  startInstall(vm: string, token: string): Promise<StartInstallResult>;
  /** Read the unit's state and confirm the installed runner, config and mise are the pinned ones. */
  installStatus(vm: string, mode?: "status-only"): Promise<InstallStatus>;
  installFailure(vm: string, token: string): Promise<string | null>;
  /**
   * Stage a fresh enrollment token without touching the install, for a retry after `enroll`
   * failed and removed the previous one. `startInstall` stages the first token itself.
   */
  stageToken(vm: string, token: string): Promise<void>;
  /**
   * Join the Paws tailnet when an auth key is configured, then wait until the VM resolves the
   * Paws host and its `/health` answers. A VM already on the tailnet only gets the reach check.
   */
  joinTailnet(vm: string): Promise<JoinTailnetResult>;
  /** Enroll the runner with the staged token, then delete the token file whatever the outcome. */
  enroll(vm: string): Promise<EnrolledRunner>;
  /** Enable and start the runner service. */
  startRunner(vm: string, mode?: "issue-vm"): Promise<void>;
  resetIdentity(vm: string): Promise<void>;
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
/**
 * The rootless Docker daemon `paws-agent-docker.service`, a user unit of paws-agent's systemd user
 * manager, runs for agent jobs as paws-agent, the default agentUser, which the config this bootstrap writes keeps.
 */
const AGENT_DOCKER_SOCKET = "/run/paws-agent-docker/docker.sock";
/** Under the stage directory: why the last install failed, when the run script knows. */
const INSTALL_ERROR_FILE = "install-error";
export const RUNNER_STATE_DIR = "/var/lib/paws-runner";

const SEMVER = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const SHA256 = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{16,256}$/;
/** A Tailscale auth key; RSA-OAEP with a 3072-bit key carries at most 318 bytes. */
const AUTHKEY = /^tskey-[A-Za-z0-9_-]{8,240}$/;
const MAX_INSTALLER_BYTES = 48 * 1024;
const MAX_CA_BYTES = 32768;
const MIN_TOKEN_KEY_BITS = 3072;

/** Every exec call, under exe.dev's 30 s limit. */
export const BOOTSTRAP_EXEC_TIMEOUT_MS = 25_000;
const POLL_INTERVAL_MS = 2_000;
/** What a poll returns of a finished step's log; enough for `tailscale status --json`. */
const LOG_TAIL_BYTES = 16 * 1024;
const ENROLL_TIMEOUT_MS = 120_000;
const START_TIMEOUT_MS = 60_000;
const RESET_TIMEOUT_MS = 60_000;
const TAILSCALE_INSTALL_TIMEOUT_MS = 300_000;
const TAILSCALE_JOIN_TIMEOUT_MS = 180_000;
/** `systemctl enable --now` plus about 30 s for the tailscaled socket to answer. */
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

export function createExeDevBootstrap(options: ExeDevBootstrapOptions): ExeDevBootstrap {
  const pinned = validate(options);
  const { exeDev } = options;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const interval = options.pollIntervalMs ?? POLL_INTERVAL_MS;

  async function exec(step: BootstrapStep, vm: string, command: string): Promise<ExeDevExecResult> {
    try {
      return await exeDev.execVm(vm, command, { timeoutMs: BOOTSTRAP_EXEC_TIMEOUT_MS });
    } catch (error) {
      if (isProvisioningError(error))
        throw new BootstrapError(step, `${vm}: ${error.message}`, { cause: error });
      throw error;
    }
  }

  /**
   * Start `script` detached as root, then poll until it exits or `budgetMs` runs out. The result
   * carries the exit status and the end of the step's log as both stdout and stderr. `secret`
   * is redacted from any log this throws with.
   */
  async function detached(
    step: BootstrapStep,
    name: DetachedStep,
    vm: string,
    script: string,
    budgetMs: number,
    secret?: string,
  ): Promise<ExeDevExecResult> {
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
    // Only a status read reports the reason; a new install retries over it.
    if (report && status === "failed" && state.Error)
      throw new BootstrapError(step, `${vm}: the runner install failed: ${logTail(state.Error)}`);
    return status;
  }

  /** Make the VM's token key, encrypt `token` to it, and have the VM decrypt it into its file. */
  async function stageToken(vm: string, token: string): Promise<void> {
    const key = await exec("token", vm, TOKEN_KEY_COMMAND);
    if (key.exitCode !== 0) throw failure("token", vm, "could not create the token key", key);
    const ciphertext = encryptSecret("token", vm, key.stdout, token);
    const staged = await exec("token", vm, tokenCommand(ciphertext));
    if (staged.exitCode !== 0) throw failure("token", vm, "could not stage the token", staged);
  }

  function checkToken(step: BootstrapStep, token: unknown): asserts token is string {
    if (typeof token !== "string" || !TOKEN.test(token))
      throw new BootstrapError(step, "The enrollment token is not a minted token.");
  }

  async function readAuthKey(tailnet: ExeDevBootstrapTailnet): Promise<string | null> {
    let key: unknown;
    try {
      key = await tailnet.authKey();
    } catch {
      throw new BootstrapError(
        "tailnet",
        "tailnet: could not read the Tailscale auth key saved on Workspace › Runner VMs.",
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

  /** Send the auth key encrypted to a fresh VM key and run `tailscale up`; the VM drops the file. */
  async function join(vm: string, authKey: string): Promise<void> {
    try {
      await runJoin(vm, authKey);
    } catch (error) {
      if (isBootstrapError(error)) error.join ??= "failed";
      throw error;
    }
  }

  async function runJoin(vm: string, authKey: string): Promise<void> {
    const key = await exec("tailnet", vm, TAILNET_KEY_COMMAND);
    if (key.exitCode !== 0)
      throw failure("tailnet", vm, "tailnet: could not create the auth key key", key);
    const ciphertext = encryptSecret("tailnet", vm, key.stdout, authKey);
    const joined = await detached(
      "tailnet",
      "tailnet-join",
      vm,
      joinCommand(vm, ciphertext),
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
      const authKey = await readAuthKey(tailnet);
      if (authKey === null) return "skipped";
      const probed = await exec("tailnet", vm, TAILNET_PROBE_COMMAND);
      if (probed.exitCode !== 0)
        throw failure("tailnet", vm, "tailnet: could not read the Tailscale state", probed);
      const state = parseTailnetProbe(probed.stdout);
      if (state.version !== pinned.tailscale.version) {
        const installed = await detached(
          "tailnet",
          "tailscale-install",
          vm,
          tailscaleInstallCommand(pinned.tailscale),
          TAILSCALE_INSTALL_TIMEOUT_MS,
        );
        if (installed.exitCode !== 0)
          throw failure("tailnet", vm, "tailnet: could not install Tailscale", installed);
      }
      if (options.exeDev.id === "exe-dev") {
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
        // A matching version skips the install, which is what starts tailscaled. On a retry, after a
        // reboot, or with a stopped daemon, start it here and wait for its socket before the join.
        const started = await detached(
          "tailnet",
          "tailscaled-start",
          vm,
          TAILSCALED_START_COMMAND,
          TAILSCALED_START_TIMEOUT_MS,
          authKey,
        );
        if (started.exitCode !== 0)
          throw failure("tailnet", vm, "tailnet: tailscaled did not start", started, authKey);
        // A daemon that kept its login (a reboot) can come back already on the tailnet.
        if (parseTailscaleStatus(started.stdout) !== "Running") {
          await join(vm, authKey);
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
      // The log holds stdout and stderr together; the paired runner is the last JSON line.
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

function validate(options: ExeDevBootstrapOptions): Pinned {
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
    // The staged file ends with the newline printf adds.
    configSha256: createHash("sha256").update(`${config}\n`).digest("hex"),
  };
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
  if (!isExeDevVmName(vm)) throw new BootstrapError(step, "The VM name is not an exe.dev name.");
}

const JOIN_FAILURE = {
  rejected:
    "tailnet: the Tailscale auth key saved on Workspace › Runner VMs is expired or revoked. Create a new one (reusable, pre-approved, tagged tag:paws-runner) and save it there, then retry.",
  unapproved:
    "tailnet: the VM is waiting for approval in the Tailscale admin console. Approve it there, or save a pre-approved key on Workspace › Runner VMs, then retry.",
} as const;

function classifyJoinFailure(output: string): keyof typeof JOIN_FAILURE | null {
  if (/invalid key|does not exist|expired/i.test(output)) return "rejected";
  if (/not yet approved/i.test(output)) return "unapproved";
  return null;
}

function failure(
  step: BootstrapStep,
  vm: string,
  what: string,
  result: ExeDevExecResult,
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
  | "runner-start"
  | "runner-reset";

function detachedPaths(name: DetachedStep) {
  const base = `${BOOTSTRAP_LOG_DIR}/${name}`;
  return { log: `${base}.log`, exit: `${base}.exit`, pid: `${base}.pid` };
}

/**
 * Stop an earlier run of the step that is still going, then start `script` as root in its own
 * session (so `kill -TERM "-<pid>"` ends its whole process group; dash's `kill` takes no `--`), with its output in `<step>.log` and its status written to `<step>.exit` when it ends.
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

/**
 * Print `exited <status>`, `running`, or `lost` when the process is gone without a status (a
 * zombie leader counts as gone, which `kill -0` would not see); once it is no longer running,
 * follow that line with the end of the log.
 */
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

/** Stop a step that ran past its budget and print the end of its log. */
function stopCommand(name: DetachedStep): string {
  const { log, pid } = detachedPaths(name);
  return `sudo sh -c ${shellQuote(
    [
      `if [ -s ${pid} ]; then kill -TERM "-$(cat ${pid})" 2>/dev/null || true; fi`,
      `tail -c 2000 ${log} 2>/dev/null || true`,
    ].join("; "),
  )}`;
}

/** The last 300 characters of a step's output, without `secret`. */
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

/** Stop a finished or failed earlier unit so the transient name is free, then start the install. */
const START_INSTALL_COMMAND = [
  `sudo systemctl stop ${BOOTSTRAP_UNIT} 2>/dev/null || true`,
  `sudo systemctl reset-failed ${BOOTSTRAP_UNIT} 2>/dev/null || true`,
  `sudo systemd-run --unit=${BOOTSTRAP_UNIT} --description='Paws runner bootstrap' --property=RemainAfterExit=yes /bin/sh ${BOOTSTRAP_STAGE_DIR}/run.sh`,
].join("; ");

const ACCOUNT_HOMES_TMPFS_COMMAND = `sudo sh -c ${shellQuote(
  [
    "set -eu",
    "homes=/var/lib/paws-agent/.paws-accounts",
    "uid=$(id -u paws-runner)",
    "gid=$(id -g paws-agent)",
    '[ ! -L "$homes" ]',
    'mkdir -p "$homes"',
    'entry="tmpfs $homes tmpfs nosuid,nodev,noexec,size=256m,mode=0770,uid=$uid,gid=$gid 0 0"',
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

/** Enroll, then remove the token file whether or not enrollment succeeded, keeping its status. */
function enrollCommand(vm: string): string {
  return [
    `sudo ${RUNNER_BINARY} runner enroll --config ${RUNNER_CONFIG_PATH} --name ${shellQuote(vm)} --token-file ${BOOTSTRAP_TOKEN_FILE}`,
    "code=$?",
    `sudo rm -f ${BOOTSTRAP_TOKEN_FILE}`,
    'exit "$code"',
  ].join("; ");
}

/**
 * Replace any earlier key at `key` (and the `stale` files) with a fresh RSA key the VM keeps
 * root-only, and print its public half.
 */
function keyCommand(key: string, ...stale: string[]): string {
  return [
    `sudo install -d -o root -g root -m 0700 ${BOOTSTRAP_STAGE_DIR}`,
    `sudo rm -f ${[key, ...stale].join(" ")}`,
    `sudo sh -c ${shellQuote(`umask 077 && openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:${MIN_TOKEN_KEY_BITS} -out ${key} 2>/dev/null`)}`,
    `sudo openssl pkey -in ${key} -pubout`,
  ].join(" && ");
}

const TOKEN_KEY_COMMAND = keyCommand(BOOTSTRAP_TOKEN_KEY);

/** A fresh key for the auth key, dropping any auth key file an interrupted join left behind. */
const TAILNET_KEY_COMMAND = keyCommand(BOOTSTRAP_TAILNET_KEY, BOOTSTRAP_AUTHKEY_FILE);

const OAEP =
  "-pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256";

function decryptInto(key: string, file: string, ciphertext: string): string {
  const part = `${file}.part`;
  const script = `set -o pipefail; umask 077; rm -f ${part} && base64 -d | openssl pkeyutl -decrypt -inkey ${key} ${OAEP} > ${part} && mv -f ${part} ${file}`;
  return `printf '%s' ${shellQuote(ciphertext)} | sudo bash -c ${shellQuote(script)}`;
}

/**
 * Decrypt the token on the VM straight into its root-owned mode 0600 file, drop the key, and fail
 * when the file came out empty (a pipeline's status is only its last command's).
 */
function tokenCommand(ciphertext: string): string {
  return [
    decryptInto(BOOTSTRAP_TOKEN_KEY, BOOTSTRAP_TOKEN_FILE, ciphertext),
    `sudo rm -f ${BOOTSTRAP_TOKEN_KEY}`,
    `sudo test -s ${BOOTSTRAP_TOKEN_FILE}`,
  ].join(" && ");
}

/**
 * Decrypt the auth key into its root-owned mode 0600 file, join the tailnet with it, then remove
 * the file and the key whether or not the join succeeded, keeping `tailscale up`'s status.
 */
function joinCommand(vm: string, ciphertext: string): string {
  return [
    [
      decryptInto(BOOTSTRAP_TAILNET_KEY, BOOTSTRAP_AUTHKEY_FILE, ciphertext),
      `sudo rm -f ${BOOTSTRAP_TAILNET_KEY}`,
      `sudo test -s ${BOOTSTRAP_AUTHKEY_FILE}`,
      `sudo ${TAILSCALE_BINARY} up --auth-key=file:${BOOTSTRAP_AUTHKEY_FILE} --hostname=${shellQuote(vm)} --timeout=120s`,
    ].join(" && "),
    "code=$?",
    `sudo rm -f ${BOOTSTRAP_AUTHKEY_FILE} ${BOOTSTRAP_TAILNET_KEY}`,
    'exit "$code"',
  ].join("; ");
}

/** Print the installed Tailscale version, then `tailscale status` as JSON (empty when absent). */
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

/** `BackendState` from `tailscale status --json`, or empty when it printed none. */
function parseTailscaleStatus(json: string): string {
  try {
    const status: unknown = JSON.parse(json);
    const state = (status as { BackendState?: unknown } | null)?.BackendState;
    if (typeof state === "string") return state;
  } catch (caughtError2) {
    journalCaught(caughtError2, "bootstrap.parseTailscaleStatus.parse", null);
    // No tailscaled yet, or it printed no status: the VM is not on the tailnet.
  }
  return "";
}

/**
 * Enable and start tailscaled (a no-op when it already runs), then try 15 times, two seconds
 * apart, for `tailscale status --json` to answer and print it. When the daemon never answers, print
 * the last journal lines and the unit's state to stderr; the failure keeps only their last 300
 * characters. The auth key is not on the VM yet, so these lines cannot hold it.
 */
const TAILSCALED_START_COMMAND = `sudo sh -c ${shellQuote(
  [
    `systemctl enable --now ${TAILSCALED_SERVICE} >/dev/null 2>&1`,
    "i=0",
    `until out=$(${TAILSCALE_BINARY} status --json --peers=false 2>/dev/null); do i=$((i+1)); if [ "$i" -ge 15 ]; then { journalctl -u ${TAILSCALED_SERVICE} --no-pager --lines=3 --output=cat; systemctl status ${TAILSCALED_SERVICE} --no-pager --lines=0 | head -n 3; } >&2 2>&1; exit 4; fi; sleep 2; done`,
    `printf '%s\\n' "$out"`,
  ].join("; "),
)}`;

/**
 * Download the pinned static release, check its SHA-256 before unpacking, install the two
 * binaries and the shipped systemd unit, and (re)start tailscaled. No install script runs.
 */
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

/**
 * Try 30 times, two seconds apart, for the VM to resolve the Paws host and for `/health` to answer, then
 * name which of the two failed. With a private Paws CA, curl trusts that CA (it is public).
 */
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

/** RSA-OAEP (SHA-256) a secret to the public key the VM printed, as base64. */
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

/**
 * What the transient unit runs as root: Docker Engine when the image has none, the runner package
 * with Docker for agent jobs granted, a check that paws-agent reaches its rootless Docker daemon,
 * the pinned mise, then the config. A failed Docker step writes its reason to `install-error`,
 * which the probe reads, and stops before the config so the install never counts as done.
 */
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

/**
 * Write the installer, unit script and config into the root-only stage directory, and put the
 * config over the installed one when an earlier attempt installed it.
 */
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

/**
 * A unit that is still starting or running is `running`; a failed unit is `failed`. Otherwise the
 * install counts as `succeeded` only when the runner, config and mise on disk are the pinned
 * ones, which also holds after a reboot has dropped the transient unit.
 */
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
