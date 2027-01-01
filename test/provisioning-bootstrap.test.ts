import { tailscalePlugin } from "./network-fixture";
import { expect, test } from "bun:test";
import { constants, createHash, generateKeyPairSync, privateDecrypt } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOOTSTRAP_EXEC_TIMEOUT_MS,
  ISSUE_SWAP_COMMAND,
  BOOTSTRAP_UNIT,
  BootstrapError,
  createRunnerBootstrap,
  type RunnerBootstrapOptions,
} from "../src/provisioning";
import { createFakeExeDev, type FakeExeDev } from "./fake-exe-dev";
import { createExeDev, EXE_DEV_EXEC_LIMIT_MS } from "../packages/plugin-exe-dev/src/client";
import { runnerFailureLine } from "../src/runner-cli";
import { transportFailure } from "../src/runner-daemon";
import {
  detachCommand,
  detaching,
  fakeClock,
  pollCommand,
  stopCommand,
} from "./provisioning-detached";

const VM = "ada-paws";
const TOKEN = "tok_0123456789abcdefABCDEF-_xyz";
const RUNNER_VERSION = "1.4.0";
const MISE_VERSION = "2026.10.18";
const MISE_SHA = "e97c38973336aa2ff350fea50f47b412b266fe263b102b7200ff1e9b118c6942";
const INSTALLER = '#!/bin/sh\nset -eu\necho "installing $1"\n';
const CONFIG = JSON.stringify({
  controlPlaneUrl: "https://paws.example.com",
});
const CONFIG_SHA = createHash("sha256").update(`${CONFIG}\n`).digest("hex");

function q(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

const PROBE = `sudo sh -c ${q(
  "systemctl show --property=LoadState,ActiveState,SubState,Result paws-bootstrap-install.service 2>/dev/null; " +
    "printf 'Version=%s\\n' \"$(dpkg-query -W -f='${db:Status-Status} ${Version}' paws-runner 2>/dev/null)\"; " +
    "printf 'Config=%s\\n' \"$(sha256sum /etc/paws-runner/config.json 2>/dev/null | cut -d' ' -f1)\"; " +
    "printf 'Mise=%s\\n' \"$(sha256sum /usr/local/bin/mise 2>/dev/null | cut -d' ' -f1)\"; " +
    "printf 'Error=%s\\n' \"$(head -c 400 /var/lib/paws-bootstrap/install-error 2>/dev/null)\"",
)}`;

const APT_INSTALL =
  "apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";
const DPKG_CONFIGURE =
  "dpkg frontend=noninteractive --force-confdef --force-confold --configure -a";

const RUN_SCRIPT = [
  "#!/bin/sh",
  "set -eu",
  "DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true",
  "stage=/var/lib/paws-bootstrap",
  `rm -f "$stage/install-error"`,
  `fail() { printf '%s\\n' "$1" | tr '\\n' ' ' > "$stage/install-error"; printf '%s\\n' "$1" >&2; exit 1; }`,
  "if ! command -v dockerd >/dev/null 2>&1; then",
  "  export DEBIAN_FRONTEND=noninteractive",
  `  { apt-get update && ${APT_INSTALL} docker.io; } || fail 'Could not install Docker Engine (the docker.io package), which agent jobs on this runner need.'`,
  "fi",
  "if ! docker compose version >/dev/null 2>&1; then",
  "  export DEBIAN_FRONTEND=noninteractive",
  "  apt-get update || true",
  `  ${APT_INSTALL} docker-compose-v2 ||`,
  `    ${APT_INSTALL} docker-compose || true`,
  "  if ! docker compose version >/dev/null 2>&1; then",
  "    echo 'docker compose is not available on this distribution; agent jobs that need it will fail'",
  "  fi",
  "fi",
  `if [ -f /var/lib/paws-runner-install/image-installed ] && [ "$(dpkg-query -W -f='\${db:Status-Status} \${Version}' paws-runner 2>/dev/null)" = 'installed ${RUNNER_VERSION}' ]; then`,
  "  /usr/bin/python3 -I -B /usr/lib/paws-runner-package/deb-control.py prepare-vm",
  "else",
  'installer_log=$(mktemp "$stage/installer.XXXXXX")',
  `trap 'rm -f "$installer_log"' EXIT`,
  `installer_output() { awk -v file="/var/lib/paws-bootstrap/enrollment-token" 'BEGIN { if (getline token < file > 0) close(file) } { if (token ~ /^[A-Za-z0-9_-]+$/) gsub(token, "[redacted]"); print }' "$installer_log"; }`,
  `PAWS_RUNNER_DOCKER_ACCESS=grant sh "$stage/install.sh" --runner '1.4.0' > "$installer_log" 2>&1 || fail "The runner installer failed: $(installer_output | tail -c 270)"`,
  "installer_output",
  'rm -f "$installer_log"',
  "fi",
  "tries=0",
  "until detail=$(runuser -u paws-runner -- docker --host unix:///run/paws-agent-docker/docker.sock info 2>&1 >/dev/null); do",
  "  tries=$((tries + 1))",
  `  [ "$tries" -lt 30 ] || fail "Docker for agent jobs is not working: paws-runner could not reach its rootless Docker daemon at /run/paws-agent-docker/docker.sock ($(printf '%s' "$detail" | tail -c 200)). Check journalctl _SYSTEMD_USER_UNIT=paws-agent-docker.service on the VM."`,
  "  sleep 1",
  "done",
  `if [ ! -x /usr/local/bin/mise ] || ! printf '%s  %s\\n' '${MISE_SHA}' /usr/local/bin/mise | sha256sum --strict --check --status; then`,
  "mise=$(mktemp)",
  `trap 'rm -f "$mise"' EXIT`,
  `curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 1 -o "$mise" 'https://github.com/jdx/mise/releases/download/v2026.10.18/mise-v2026.10.18-linux-x64'`,
  `printf '%s  %s\\n' '${MISE_SHA}' "$mise" | sha256sum --strict --check -`,
  `install -o root -g root -m 0755 "$mise" /usr/local/bin/mise`,
  "fi",
  "install -d -o root -g root -m 0755 /etc/paws-runner",
  `install -o root -g paws-runner -m 0640 "$stage/config.json" /etc/paws-runner/config.json`,
  "",
].join("\n");

const writeTo = (mode: string, file: string) =>
  `sudo bash -c ${q(`umask 077; rm -f ${file}.part && cat > ${file}.part && chmod ${mode} ${file}.part && mv -f ${file}.part ${file}`)}`;

const STAGE = [
  "sudo install -d -o root -g root -m 0700 /var/lib/paws-bootstrap",
  `printf '%s' ${q(INSTALLER)} | ${writeTo("0700", "/var/lib/paws-bootstrap/install.sh")}`,
  `printf '%s' ${q(RUN_SCRIPT)} | ${writeTo("0700", "/var/lib/paws-bootstrap/run.sh")}`,
  `printf '%s\\n' ${q(CONFIG)} | ${writeTo("0600", "/var/lib/paws-bootstrap/config.json")}`,
  "{ sudo test ! -e /etc/paws-runner/config.json || sudo install -o root -g paws-runner -m 0640 /var/lib/paws-bootstrap/config.json /etc/paws-runner/config.json; }",
].join(" && ");

const TOKEN_KEY = [
  "sudo install -d -o root -g root -m 0700 /var/lib/paws-bootstrap",
  "sudo rm -f /var/lib/paws-bootstrap/token-key.pem",
  `sudo sh -c 'umask 077 && openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out /var/lib/paws-bootstrap/token-key.pem 2>/dev/null'`,
  "sudo openssl pkey -in /var/lib/paws-bootstrap/token-key.pem -pubout",
].join(" && ");

const TOKEN_PREFIX = "printf '%s' '";
const TOKEN_SUFFIX =
  "' | sudo bash -c 'set -o pipefail; umask 077; rm -f /var/lib/paws-bootstrap/enrollment-token.part" +
  " && base64 -d | openssl pkeyutl -decrypt -inkey /var/lib/paws-bootstrap/token-key.pem " +
  "-pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256 " +
  "> /var/lib/paws-bootstrap/enrollment-token.part" +
  " && mv -f /var/lib/paws-bootstrap/enrollment-token.part /var/lib/paws-bootstrap/enrollment-token'" +
  " && sudo rm -f /var/lib/paws-bootstrap/token-key.pem" +
  " && sudo test -s /var/lib/paws-bootstrap/enrollment-token";
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TOKEN_COMMAND = new RegExp(
  `^${escape(TOKEN_PREFIX)}([A-Za-z0-9+/=]+)${escape(TOKEN_SUFFIX)}$`,
);

const KEY = generateKeyPairSync("rsa", { modulusLength: 3072 });
const PUBLIC_PEM = KEY.publicKey.export({ type: "spki", format: "pem" }).toString();

function decryptToken(command: string): string {
  const ciphertext = TOKEN_COMMAND.exec(command)?.[1];
  if (ciphertext === undefined) throw new Error(`not a token command: ${command}`);
  return privateDecrypt(
    { key: KEY.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(ciphertext, "base64"),
  ).toString("utf8");
}

function scriptToken(exe: FakeExeDev): void {
  exe.scriptExec(VM, TOKEN_KEY, { stdout: PUBLIC_PEM });
  exe.scriptExec(VM, TOKEN_COMMAND, {});
}

function expectTokenOnlyEncrypted(sent: string[]): void {
  expect(sent.filter((command) => command.includes(TOKEN))).toEqual([]);
  const encrypted = sent.filter((command) => TOKEN_COMMAND.test(command));
  expect(encrypted).toHaveLength(1);
  expect(decryptToken(encrypted[0]!)).toBe(TOKEN);
}

const START_INSTALL =
  "sudo systemctl stop paws-bootstrap-install.service 2>/dev/null || true; " +
  "sudo systemctl reset-failed paws-bootstrap-install.service 2>/dev/null || true; " +
  "sudo systemd-run --unit=paws-bootstrap-install.service --description='Paws runner bootstrap' --property=RemainAfterExit=yes /bin/sh /var/lib/paws-bootstrap/run.sh";

const ENROLL =
  "sudo /opt/paws-runner/bin/paws-runner runner enroll --config /etc/paws-runner/config.json --name 'ada-paws' --token-file /var/lib/paws-bootstrap/enrollment-token; " +
  'code=$?; sudo rm -f /var/lib/paws-bootstrap/enrollment-token; exit "$code"';

const START_RUNNER = "sudo systemctl enable --now paws-runner.service";
const RESET_IDENTITY =
  "sudo systemctl stop paws-runner.service && sudo rm -rf /var/lib/paws-runner/identity /var/lib/paws-runner/token /var/lib/paws-runner/commands.db /var/lib/paws-runner/commands.db-wal /var/lib/paws-runner/commands.db-shm";

function probe(state: {
  active?: string;
  sub?: string;
  version?: string;
  config?: string;
  mise?: string;
  error?: string;
}): string {
  return [
    `LoadState=${state.active ? "loaded" : "not-found"}`,
    `ActiveState=${state.active ?? "inactive"}`,
    `SubState=${state.sub ?? "dead"}`,
    "Result=success",
    `Version=${state.version ?? ""}`,
    `Config=${state.config ?? ""}`,
    `Mise=${state.mise ?? ""}`,
    `Error=${state.error ?? ""}`,
    "",
  ].join("\n");
}

const INSTALLED = { version: `installed ${RUNNER_VERSION}`, config: CONFIG_SHA, mise: MISE_SHA };

function options(exeDev: RunnerBootstrapOptions["provider"] | FakeExeDev): RunnerBootstrapOptions {
  return {
    provider: "scriptExec" in exeDev ? detaching(exeDev) : exeDev,
    clock: fakeClock(),
    runnerVersion: RUNNER_VERSION,
    installer: INSTALLER,
    mise: { version: MISE_VERSION, sha256: MISE_SHA },
    controlPlaneUrl: "https://paws.example.com",
    serverCa: null,
  };
}

function setup(): FakeExeDev {
  const exe = createFakeExeDev();
  exe.addVm(VM);
  return exe;
}

function commands(exe: FakeExeDev): string[] {
  return exe.calls.flatMap((call) => (call.operation === "execVm" ? [call.command] : []));
}

async function bootstrapError(promise: Promise<unknown>): Promise<BootstrapError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(BootstrapError);
    return error as BootstrapError;
  }
  throw new Error("expected a BootstrapError");
}

test("startInstall stages the installer, run script, config and token, then starts the unit", async () => {
  const exe = setup();
  exe.scriptExec(VM, PROBE, { stdout: probe({}) });
  exe.scriptExec(VM, STAGE, {});
  scriptToken(exe);
  exe.scriptExec(VM, START_INSTALL, {
    stdout: "Running as unit: paws-bootstrap-install.service\n",
  });

  expect(await createRunnerBootstrap(options(exe)).startInstall(VM, TOKEN)).toBe("started");
  const sent = commands(exe);
  expect(sent).toHaveLength(5);
  expect(sent[3]).toMatch(TOKEN_COMMAND);
  expect(exe.calls).toEqual([
    { operation: "execVm", vm: VM, command: PROBE, timeoutMs: 25_000 },
    { operation: "execVm", vm: VM, command: STAGE, timeoutMs: 25_000 },
    { operation: "execVm", vm: VM, command: TOKEN_KEY, timeoutMs: 25_000 },
    { operation: "execVm", vm: VM, command: sent[3]!, timeoutMs: 25_000 },
    { operation: "execVm", vm: VM, command: START_INSTALL, timeoutMs: 25_000 },
  ]);
  expectTokenOnlyEncrypted(sent);
});

test("startInstall is a no-op while the install runs or after it succeeded", async () => {
  for (const state of [
    { active: "active", sub: "running" },
    { active: "activating", sub: "start" },
  ]) {
    const exe = setup();
    exe.scriptExec(VM, PROBE, { stdout: probe(state) });
    expect(await createRunnerBootstrap(options(exe)).startInstall(VM, TOKEN)).toBe("running");
    expect(commands(exe)).toEqual([PROBE]);
  }
  for (const state of [{ active: "active", sub: "exited", ...INSTALLED }, INSTALLED]) {
    const exe = setup();
    exe.scriptExec(VM, PROBE, { stdout: probe(state) });
    expect(await createRunnerBootstrap(options(exe)).startInstall(VM, TOKEN)).toBe("succeeded");
    expect(commands(exe)).toEqual([PROBE]);
  }
});

test("startInstall restarts a failed install or one that installed something else", async () => {
  for (const state of [
    { active: "failed", sub: "failed", ...INSTALLED },
    { active: "active", sub: "exited", ...INSTALLED, version: "installed 1.3.9" },
    { active: "active", sub: "exited", ...INSTALLED, config: "0".repeat(64) },
    { ...INSTALLED, mise: "" },
  ]) {
    const exe = setup();
    exe.scriptExec(VM, PROBE, { stdout: probe(state) });
    exe.scriptExec(VM, STAGE, {});
    scriptToken(exe);
    exe.scriptExec(VM, START_INSTALL, {});
    expect(await createRunnerBootstrap(options(exe)).startInstall(VM, TOKEN)).toBe("started");
    const sent = commands(exe);
    expect(sent).toEqual([PROBE, STAGE, TOKEN_KEY, sent[3]!, START_INSTALL]);
    expectTokenOnlyEncrypted(sent);
  }
});

test("startInstall fails with BootstrapError('install') when staging or the unit fails", async () => {
  const exe = setup();
  exe.scriptExec(VM, PROBE, { stdout: probe({}) });
  exe.scriptExec(VM, STAGE, { exitCode: 1, stderr: "sudo: a password is required\n" });
  const error = await bootstrapError(createRunnerBootstrap(options(exe)).startInstall(VM, TOKEN));
  expect(error.step).toBe("install");
  expect(error.message).toBe(
    "ada-paws: could not stage the install (exit 1): sudo: a password is required",
  );

  const unit = setup();
  unit.scriptExec(VM, PROBE, { stdout: probe({}) });
  unit.scriptExec(VM, STAGE, {});
  scriptToken(unit);
  unit.scriptExec(VM, START_INSTALL, { exitCode: 1 });
  expect(
    (await bootstrapError(createRunnerBootstrap(options(unit)).startInstall(VM, TOKEN))).step,
  ).toBe("install");

  const transport = setup();
  transport.fail("execVm", "timeout");
  const wrapped = await bootstrapError(
    createRunnerBootstrap(options(transport)).startInstall(VM, TOKEN),
  );
  expect(wrapped.step).toBe("install");
});

test("token staging fails with BootstrapError('token') and never sends the token to a bad key", async () => {
  const weak = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .publicKey.export({ type: "spki", format: "pem" })
    .toString();
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" })
    .publicKey.export({ type: "spki", format: "pem" })
    .toString();
  for (const key of [
    { exitCode: 1, stderr: "openssl: not found\n" },
    { stdout: "" },
    { stdout: "-----BEGIN PUBLIC KEY-----\nnot a key\n-----END PUBLIC KEY-----\n" },
    { stdout: weak },
    { stdout: ec },
  ]) {
    const exe = setup();
    exe.scriptExec(VM, PROBE, { stdout: probe({}) });
    exe.scriptExec(VM, STAGE, {});
    exe.scriptExec(VM, TOKEN_KEY, key);
    const error = await bootstrapError(createRunnerBootstrap(options(exe)).startInstall(VM, TOKEN));
    expect(error.step).toBe("token");
    expect(commands(exe)).toEqual([PROBE, STAGE, TOKEN_KEY]);
  }

  const decrypt = setup();
  decrypt.scriptExec(VM, TOKEN_KEY, { stdout: PUBLIC_PEM });
  decrypt.scriptExec(VM, TOKEN_COMMAND, { exitCode: 1 });
  const error = await bootstrapError(createRunnerBootstrap(options(decrypt)).stageToken(VM, TOKEN));
  expect(error.step).toBe("token");
  expect(error.message).toBe("ada-paws: could not stage the token (exit 1).");
});

test("stageToken stages a fresh token without touching the install", async () => {
  const exe = setup();
  scriptToken(exe);
  const bootstrap = createRunnerBootstrap(options(exe));
  await bootstrap.stageToken(VM, TOKEN);
  const sent = commands(exe);
  expect(exe.calls).toEqual([
    { operation: "execVm", vm: VM, command: TOKEN_KEY, timeoutMs: 25_000 },
    { operation: "execVm", vm: VM, command: sent[1]!, timeoutMs: 25_000 },
  ]);
  expectTokenOnlyEncrypted(sent);

  for (const token of ["short", `${TOKEN}'; reboot`]) {
    expect((await bootstrapError(bootstrap.stageToken(VM, token))).step).toBe("token");
  }
  expect((await bootstrapError(bootstrap.stageToken("Bad VM", TOKEN))).step).toBe("token");
  expect(exe.calls).toHaveLength(2);
});

test("startInstall refuses a token that is not a minted token before any command", async () => {
  const exe = setup();
  const bootstrap = createRunnerBootstrap(options(exe));
  for (const token of ["short", `${TOKEN}'; reboot`, `${TOKEN}\n`, "x".repeat(257)]) {
    expect((await bootstrapError(bootstrap.startInstall(VM, token))).step).toBe("install");
  }
  expect((await bootstrapError(bootstrap.startInstall("Bad VM", TOKEN))).step).toBe("install");
  expect(exe.calls).toEqual([]);
});

test("installStatus reports running, succeeded or failed from the unit and the installed files", async () => {
  const cases: [Parameters<typeof probe>[0], string][] = [
    [{ active: "active", sub: "running" }, "running"],
    [{ active: "deactivating", sub: "stop-sigterm" }, "running"],
    [{ active: "active", sub: "exited", ...INSTALLED }, "succeeded"],
    [INSTALLED, "succeeded"],
    [{ active: "failed", sub: "failed" }, "failed"],
    [{ active: "active", sub: "exited", ...INSTALLED, mise: "1".repeat(64) }, "failed"],
    [{ ...INSTALLED, version: `deinstall ${RUNNER_VERSION}` }, "failed"],
    [{}, "failed"],
  ];
  for (const [state, expected] of cases) {
    const exe = setup();
    exe.scriptExec(VM, PROBE, { stdout: probe(state) });
    expect(await createRunnerBootstrap(options(exe)).installStatus(VM)).toBe(expected as never);
    expect(exe.calls).toEqual([{ operation: "execVm", vm: VM, command: PROBE, timeoutMs: 25_000 }]);
  }

  const docker = setup();
  docker.scriptExec(VM, PROBE, {
    stdout: probe({
      active: "failed",
      sub: "failed",
      error: "Docker for agent jobs is not working.",
    }),
  });
  const reason = await bootstrapError(createRunnerBootstrap(options(docker)).installStatus(VM));
  expect([reason.step, reason.message]).toEqual([
    "status",
    `${VM}: the runner install failed: Docker for agent jobs is not working.`,
  ]);

  const broken = setup();
  broken.scriptExec(VM, PROBE, { exitCode: 255 });
  expect(
    (await bootstrapError(createRunnerBootstrap(options(broken)).installStatus(VM))).step,
  ).toBe("status");
});

test("the install journal tail is bounded and redacts the enrollment token", async () => {
  const exe = setup();
  const command = `sudo journalctl --unit=${BOOTSTRAP_UNIT} --output=cat --lines=30 --no-pager`;
  exe.scriptExec(VM, command, {
    stdout: `${"x".repeat(2300)}\n${TOKEN}\nE: Unable to locate package foo\n`,
  });
  const tail = await createRunnerBootstrap(options(exe)).installFailure(VM, TOKEN);
  expect(tail?.length).toBeLessThanOrEqual(2000);
  expect(tail?.endsWith("[redacted]\nE: Unable to locate package foo")).toBe(true);
  expect(tail).not.toContain(TOKEN);
});

test("enroll runs the enroll command with the token file and returns the runner", async () => {
  const exe = setup();
  const paired = JSON.stringify({ paired: true, runnerId: "run_01", workspaceId: "ws_01" });
  exe.scriptExec(VM, STAGE, {});
  exe.scriptExec(VM, ENROLL, { stdout: `${paired}\n` });
  const bootstrap = createRunnerBootstrap(options(exe));

  expect(await bootstrap.enroll(VM)).toEqual({ runnerId: "run_01", workspaceId: "ws_01" });
  expect(await bootstrap.enroll(VM)).toEqual({ runnerId: "run_01", workspaceId: "ws_01" });
  expect(exe.calls).toEqual([
    { operation: "execVm", vm: VM, command: STAGE, timeoutMs: 25_000 },
    { operation: "execVm", vm: VM, command: ENROLL, timeoutMs: null },
    { operation: "execVm", vm: VM, command: STAGE, timeoutMs: 25_000 },
    { operation: "execVm", vm: VM, command: ENROLL, timeoutMs: null },
  ]);
  expect(ENROLL).not.toContain(TOKEN);
});

test("enroll fails with BootstrapError('enroll') on anything but a paired runner", async () => {
  const outputs = [
    {
      exitCode: 1,
      stderr: "Runner command failed. Check the service identity, configuration and enrollment.\n",
    },
    { stdout: "" },
    { stdout: "not json\n" },
    { stdout: `${JSON.stringify({ paired: false, runnerId: "run_01", workspaceId: "ws_01" })}\n` },
    { stdout: `${JSON.stringify({ phase: "pending", code: "ABCD" })}\n` },
    { stdout: `${JSON.stringify({ paired: true, runnerId: "", workspaceId: "ws_01" })}\n` },
  ];
  for (const output of outputs) {
    const exe = setup();
    exe.scriptExec(VM, STAGE, {});
    exe.scriptExec(VM, ENROLL, output);
    const error = await bootstrapError(createRunnerBootstrap(options(exe)).enroll(VM));
    expect(error.step).toBe("enroll");
  }
  const transport = setup();
  transport.fail("execVm", "unauthorized");
  expect((await bootstrapError(createRunnerBootstrap(options(transport)).enroll(VM))).step).toBe(
    "enroll",
  );
});

test("an enroll failure keeps the runner's cause in the step error", async () => {
  const url = new URL("https://paws.example.com/api/runner-enrollments");
  const dns = Object.assign(new Error(`getaddrinfo ENOTFOUND ${TOKEN}`), { code: "ENOTFOUND" });
  const line = runnerFailureLine(transportFailure(dns, url, "POST", url.pathname, 5), [TOKEN]);
  const exe = setup();
  exe.scriptExec(VM, STAGE, {});
  exe.scriptExec(VM, ENROLL, { exitCode: 1, stderr: `${line}\n` });
  const error = await bootstrapError(createRunnerBootstrap(options(exe)).enroll(VM));
  expect(error.step).toBe("enroll");
  expect(error.message).toContain("Cause: DNS lookup failed for paws.example.com (ENOTFOUND).");
  expect(error.message).not.toContain(TOKEN);
  const long = `${line.slice(0, line.indexOf("Cause: "))}Cause: ${"x".repeat(299)}.`;
  const tail = setup();
  tail.scriptExec(VM, STAGE, {});
  tail.scriptExec(VM, ENROLL, { exitCode: 1, stderr: `${long}\n` });
  const trimmed = await bootstrapError(createRunnerBootstrap(options(tail)).enroll(VM));
  expect(trimmed.message).toContain(`${"x".repeat(299)}.`);
});

test("startRunner enables and starts the runner service", async () => {
  const exe = setup();
  exe.scriptExec(VM, START_RUNNER, {});
  await createRunnerBootstrap(options(exe)).startRunner(VM);
  expect(exe.calls).toEqual([
    { operation: "execVm", vm: VM, command: START_RUNNER, timeoutMs: null },
  ]);

  const failing = setup();
  failing.scriptExec(VM, START_RUNNER, { exitCode: 1, stderr: "Unit not found\n" });
  const error = await bootstrapError(createRunnerBootstrap(options(failing)).startRunner(VM));
  expect(error.step).toBe("start");
});

test("issue VM startup prepares private sign-in storage before enabling the service", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paws-account-tmpfs-"));
  try {
    const homes = join(dir, "accounts");
    const fstab = join(dir, "fstab");
    const markerPath = "/etc/paws-runner/issue-vm";
    const marker = join(dir, "paws-runner", "issue-vm");
    writeFileSync(
      fstab,
      `proc /proc proc defaults 0 0\ntmpfs ${homes} tmpfs nosuid,nodev,noexec,size=256m,mode=0700,uid=123,gid=456 0 0\n`,
    );
    const exe = setup();
    const setupMount = /^sudo sh -c 'set -eu\nhomes=/;
    const setupMarker = `sudo install -D -o root -g root -m 0644 /dev/null ${markerPath} && sudo test -f ${markerPath}`;
    let writeMarker = true;
    exe.scriptExec(VM, setupMarker, (command) => {
      const result = Bun.spawnSync([
        "sh",
        "-c",
        command
          .replace("sudo install -D -o root -g root", writeMarker ? "install -D" : "true")
          .replace("sudo test", "test")
          .replaceAll(markerPath, q(marker)),
      ]);
      return { exitCode: result.exitCode, stderr: result.stderr.toString() };
    });
    let tmpfs = true;
    exe.scriptExec(VM, setupMount, (command) => {
      const body = command.slice("sudo sh -c '".length, -1).replaceAll(`'\\''`, "'");
      const mocks = [
        'id() { if [ "$*" = "-u paws-runner" ]; then echo 123; else [ "$*" = "-g paws-runner" ] && echo 456; fi; }',
        "mountpoint() { test -f mounted; }",
        'mount() { if [ "$1" = -o ]; then echo "$2" >> mounted; else [ -d "$2" ] && echo mounted >> mounted; fi; }',
        `findmnt() { [ "$*" = "-rn --mountpoint $homes --types tmpfs" ] && ${tmpfs} && test -f mounted; }`,
        "stat() { echo 123:456:700; }",
      ].join("\n");
      const result = Bun.spawnSync(
        [
          "sh",
          "-c",
          mocks +
            "\n" +
            body
              .replace("/var/lib/paws-agent/.paws-accounts", q(homes))
              .replaceAll("/etc/fstab", q(fstab)),
        ],
        { cwd: dir },
      );
      return { exitCode: result.exitCode, stderr: result.stderr.toString() };
    });
    exe.scriptExec(VM, ISSUE_SWAP_COMMAND, () => ({ exitCode: 1, stderr: "no zram" }));
    const listFile = "/etc/paws-runner/agents.sha256";
    const list = join(dir, "paws-runner", "agents.sha256");
    exe.scriptExec(VM, /agents\.sha256$/, (command) => {
      const result = Bun.spawnSync([
        "sh",
        "-c",
        command
          .replace("sudo install -D -o root -g root", "install -D")
          .replace("sudo rm", "rm")
          .replaceAll(listFile, q(list)),
      ]);
      return { exitCode: result.exitCode, stderr: result.stderr.toString() };
    });
    const checksums: (string | null)[] = [];
    const entry = `proc /proc proc defaults 0 0\ntmpfs ${homes} tmpfs nosuid,nodev,size=256m,mode=0700,uid=123,gid=456 0 0\n`;
    exe.scriptExec(VM, START_RUNNER, () => {
      expect(readFileSync(marker, "utf8")).toBe("");
      expect(readFileSync(fstab, "utf8")).toBe(entry);
      expect(readFileSync(`${fstab}.paws-backup`, "utf8")).toContain("noexec");
      expect(readdirSync(dir).filter((name) => /^fstab\.\w{6}$/.test(name))).toEqual([]);
      expect(readFileSync(join(dir, "mounted"), "utf8")).toBe("mounted\n");
      checksums.push(existsSync(list) ? readFileSync(list, "utf8") : null);
      return {};
    });
    const bootstrap = createRunnerBootstrap(options(exe));
    const sha256 = "a".repeat(64);
    await bootstrap.startRunner(VM, "issue-vm", sha256);
    await bootstrap.startRunner(VM, "issue-vm", null);
    expect(checksums).toEqual([`${sha256}\n`, null]);
    tmpfs = false;
    const error = await bootstrapError(bootstrap.startRunner(VM, "issue-vm"));
    expect(error.step).toBe("account-homes-tmpfs");
    rmSync(marker);
    writeMarker = false;
    const missingMarker = await bootstrapError(bootstrap.startRunner(VM, "issue-vm"));
    expect(missingMarker.step).toBe("issue-vm-marker");
    expect(missingMarker.message).toContain(markerPath);
    expect(commands(exe)).toEqual([
      setupMarker,
      expect.stringMatching(setupMount),
      ISSUE_SWAP_COMMAND,
      `printf '%s\\n' ${sha256} | sudo install -D -o root -g root -m 0644 /dev/stdin ${listFile}`,
      START_RUNNER,
      setupMarker,
      expect.stringMatching(setupMount),
      ISSUE_SWAP_COMMAND,
      `sudo rm -f ${listFile}`,
      START_RUNNER,
      setupMarker,
      expect.stringMatching(setupMount),
      setupMarker,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resetIdentity stops the runner and removes its identity and command store", async () => {
  const exe = setup();
  exe.scriptExec(VM, RESET_IDENTITY, {});
  await createRunnerBootstrap(options(exe)).resetIdentity(VM);
  expect(exe.calls).toEqual([
    { operation: "execVm", vm: VM, command: RESET_IDENTITY, timeoutMs: null },
  ]);

  const failing = setup();
  failing.scriptExec(VM, RESET_IDENTITY, { exitCode: 1, stderr: "permission denied\n" });
  const error = await bootstrapError(createRunnerBootstrap(options(failing)).resetIdentity(VM));
  expect(error.step).toBe("reset");
  expect(error.message).toContain("permission denied");
  const invalid = await bootstrapError(
    createRunnerBootstrap(options(setup())).resetIdentity("Bad VM"),
  );
  expect(invalid.step).toBe("reset");
});

test("unpinned or invalid inputs are refused before any command runs", () => {
  const exe = setup();
  const base = options(exe);
  const invalid: Partial<RunnerBootstrapOptions>[] = [
    { runnerVersion: "latest" },
    { runnerVersion: "v1.4.0" },
    { mise: { version: "latest", sha256: MISE_SHA } },
    { mise: { version: MISE_VERSION, sha256: "" } },
    { mise: { version: MISE_VERSION, sha256: MISE_SHA.toUpperCase() } },
    { mise: { version: MISE_VERSION } as never },
    { mise: { version: MISE_VERSION, sha256: MISE_SHA, platform: "darwin-arm64" as never } },
    { installer: "" },
    { controlPlaneUrl: "ftp://paws.example.com" },
    { controlPlaneUrl: "not a url" },
    {
      controlPlaneUrl: "http://paws.example.com",
      serverCa: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
    },
    { serverCa: "secret" },
  ];
  for (const change of invalid) {
    let step: string | null = null;
    try {
      createRunnerBootstrap({ ...base, ...change });
    } catch (error) {
      expect(error).toBeInstanceOf(BootstrapError);
      step = (error as BootstrapError).step;
    }
    expect(step).toBe("config");
  }
  expect(exe.calls).toEqual([]);
});

test("the config carries the server CA but no repository list or secret", async () => {
  const exe = setup();
  const ca = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
  exe.scriptExec(VM, PROBE, { stdout: probe({}) });
  exe.scriptExec(VM, /\/var\/lib\/paws-bootstrap\/install\.sh/, {});
  scriptToken(exe);
  exe.scriptExec(VM, START_INSTALL, {});
  await createRunnerBootstrap({
    ...options(exe),
    serverCa: ca,
  }).startInstall(VM, TOKEN);
  const config = JSON.stringify({
    controlPlaneUrl: "https://paws.example.com",
    serverCa: ca,
  });
  expect(commands(exe)[1]).toContain(
    `printf '%s\\n' ${q(config)} | ${writeTo("0600", "/var/lib/paws-bootstrap/config.json")}`,
  );
});

test("a plain http Paws address goes into the config as it is", async () => {
  const exe = setup();
  exe.scriptExec(VM, PROBE, { stdout: probe({}) });
  exe.scriptExec(VM, /\/var\/lib\/paws-bootstrap\/install\.sh/, {});
  scriptToken(exe);
  exe.scriptExec(VM, START_INSTALL, {});
  await createRunnerBootstrap({
    ...options(exe),
    controlPlaneUrl: "http://10.0.0.5:8789",
  }).startInstall(VM, TOKEN);
  const config = JSON.stringify({ controlPlaneUrl: "http://10.0.0.5:8789" });
  expect(commands(exe)[1]).toContain(
    `printf '%s\\n' ${q(config)} | ${writeTo("0600", "/var/lib/paws-bootstrap/config.json")}`,
  );
});

test("the exe.dev token never appears in a command sent to the VM", async () => {
  const secret = "exe-secret-token-123";
  const bodies: string[] = [];
  const headers: string[] = [];
  const exe = createExeDev({
    readToken: () => secret,
    fetch: async (_url, init) => {
      const body = String(init.body);
      bodies.push(body);
      headers.push(new Headers(init.headers).get("authorization") ?? "");
      const output = body.includes("-pubout") ? PUBLIC_PEM : probe({});
      const stdout = Buffer.from(output).toString("base64");
      return new Response(`{"stdout":"${stdout}"}\n{"exit_code":0}\n`, { status: 200 });
    },
  });
  expect(await createRunnerBootstrap(options(exe)).startInstall(VM, TOKEN)).toBe("started");
  expect(bodies).toHaveLength(5);
  expect(bodies.some((body) => body.includes(TOKEN))).toBe(false);
  expect(bodies.every((body) => body.startsWith(`ssh ${VM} `) && !body.includes(secret))).toBe(
    true,
  );
  expect(headers.every((header) => header === `Bearer ${secret}`)).toBe(true);
});

function localVm() {
  const root = mkdtempSync(join(tmpdir(), "paws-bootstrap-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const executable = (name: string, body: string) => {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  };
  executable(
    "sudo",
    [
      "#!/bin/sh",
      'if [ "$1" = /opt/paws-runner/bin/paws-runner ]; then echo "Runner command failed." >&2; exit 1; fi',
      'exec "$@"',
      "",
    ].join("\n"),
  );
  executable(
    "install",
    [
      "#!/bin/sh",
      'mode=""; dir=0',
      "while [ $# -gt 0 ]; do",
      "  case $1 in -d) dir=1 ;; -o|-g) shift ;; -m) shift; mode=$1 ;; *) break ;; esac",
      "  shift",
      "done",
      'if [ "$dir" = 1 ]; then mkdir -p "$1"; exit 0; fi',
      'cat "$1" > "$2"',
      `printf '%s %s\\n' "$mode" "$2" >> ${q(join(root, "modes"))}`,
      "",
    ].join("\n"),
  );
  const stage = join(root, "var/lib/paws-bootstrap");
  const etc = join(root, "etc/paws-runner");
  const local = (text: string) =>
    text.replaceAll("/var/lib/paws-bootstrap", stage).replaceAll("/etc/paws-runner", etc);
  const run = (command: string) => {
    const result = Bun.spawnSync(["/bin/sh", "-c", local(command)], {
      env: { PATH: `${bin}:/usr/bin:/bin` },
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
  const modes = () => readFileSync(join(root, "modes"), "utf8").replaceAll(stage, "<stage>");
  return { stage, installed: join(etc, "config.json"), local, run, modes };
}

test("the staged files land with the right modes and the commands are valid shell", () => {
  const vm = localVm();
  expect(vm.run(STAGE).exitCode).toBe(0);
  expect(readFileSync(join(vm.stage, "install.sh"), "utf8")).toBe(INSTALLER);
  expect(readFileSync(join(vm.stage, "run.sh"), "utf8")).toBe(vm.local(RUN_SCRIPT));
  expect(readFileSync(join(vm.stage, "config.json"), "utf8")).toBe(`${CONFIG}\n`);
  for (const [name, mode] of [
    ["install.sh", 0o700],
    ["run.sh", 0o700],
    ["config.json", 0o600],
  ] as const)
    expect(statSync(join(vm.stage, name)).mode & 0o777).toBe(mode);
  expect(STAGE).not.toContain("/dev/stdin");
  for (const script of [
    RUN_SCRIPT,
    PROBE,
    TOKEN_KEY,
    START_INSTALL,
    ENROLL,
    START_RUNNER,
    RESET_IDENTITY,
  ]) {
    expect(Bun.spawnSync(["/bin/sh", "-n", "-c", script]).exitCode).toBe(0);
  }
});

test("a token that doesn't decrypt fails the token command and leaves no token file", async () => {
  const exe = setup();
  scriptToken(exe);
  await createRunnerBootstrap(options(exe)).stageToken(VM, TOKEN);
  const command = commands(exe).find((sent) => TOKEN_COMMAND.test(sent))!;
  const vm = localVm();
  mkdirSync(vm.stage, { recursive: true });
  writeFileSync(
    join(vm.stage, "token-key.pem"),
    KEY.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  );
  const ciphertext = TOKEN_COMMAND.exec(command)![1]!;
  const wrong = command.replace(ciphertext, Buffer.from("not a ciphertext").toString("base64"));
  expect(vm.run(wrong).exitCode).not.toBe(0);
  expect(existsSync(join(vm.stage, "enrollment-token"))).toBe(false);
});

test("a second startInstall or enroll puts the config it computes now over an earlier attempt's", async () => {
  const OLD = `${JSON.stringify({ controlPlaneUrl: "https://paws.example.com", conversationConcurrency: 4 })}\n`;
  for (const second of ["startInstall", "enroll"] as const) {
    const vm = localVm();
    const { installed } = vm;
    mkdirSync(join(installed, ".."), { recursive: true });
    mkdirSync(vm.stage, { recursive: true });
    writeFileSync(join(vm.stage, "config.json"), OLD);
    writeFileSync(installed, OLD);
    const exe = setup();
    exe.scriptExec(VM, STAGE, (command) => vm.run(command));
    const oldSha = createHash("sha256").update(OLD).digest("hex");
    exe.scriptExec(VM, PROBE, {
      stdout: probe({ active: "active", sub: "exited", ...INSTALLED, config: oldSha }),
    });
    scriptToken(exe);
    exe.scriptExec(VM, START_INSTALL, {});
    const paired = JSON.stringify({ paired: true, runnerId: "run_01", workspaceId: "ws_01" });
    exe.scriptExec(VM, ENROLL, { stdout: `${paired}\n` });
    const bootstrap = createRunnerBootstrap(options(exe));

    if (second === "startInstall") expect(await bootstrap.startInstall(VM, TOKEN)).toBe("started");
    else expect(await bootstrap.enroll(VM)).toEqual({ runnerId: "run_01", workspaceId: "ws_01" });
    expect(commands(exe)).toContain(STAGE);
    expect(readFileSync(join(vm.stage, "config.json"), "utf8")).toBe(`${CONFIG}\n`);
    expect(readFileSync(installed, "utf8")).toBe(`${CONFIG}\n`);
    expect(statSync(join(vm.stage, "config.json")).mode & 0o777).toBe(0o600);
    expect(vm.modes()).toContain(`0640 ${installed}\n`);
  }
});

function runInstall(
  host: {
    dockerd: boolean;
    aptGet: number;
    runuser: number;
    installer?: string;
    imageVersion?: string;
    composePackage?: "docker-compose-v2" | "docker-compose" | "unavailable";
  },
  stage = STAGE,
) {
  const vm = localVm();
  expect(vm.run(stage).exitCode).toBe(0);
  if (host.installer) {
    writeFileSync(join(vm.stage, "install.sh"), host.installer);
    writeFileSync(join(vm.stage, "enrollment-token"), TOKEN);
  }
  const bin = mkdtempSync(join(tmpdir(), "paws-run-script-"));
  const log = join(bin, "calls");
  const stub = (name: string, exit: number, echo = "", body = `exit ${exit}`) => {
    const line = `printf '%s\\n' "${name}${echo} $*" >> ${q(log)}`;
    writeFileSync(join(bin, name), `#!/bin/sh\n${line}\n${body}\n`, { mode: 0o755 });
  };
  stub("dpkg", 1, " frontend=$DEBIAN_FRONTEND");
  if (host.dockerd) stub("dockerd", 0);
  const compose = q(join(bin, "compose-installed"));
  stub("docker", 0, "", host.composePackage ? `test -f ${compose}` : "exit 0");
  stub(
    "apt-get",
    host.aptGet,
    "",
    `case "$*" in
      *" ${host.composePackage}") : > ${compose}; exit 0 ;;
      *" docker-compose-v2"|*" docker-compose") exit 100 ;;
      *) exit ${host.aptGet} ;;
    esac`,
  );
  stub("sh", 0, " access=$PAWS_RUNNER_DOCKER_ACCESS", 'exec /bin/sh "$@"');
  stub("runuser", host.runuser);
  stub("sleep", 0);
  stub("curl", 1);
  stub("install", 0);
  if (host.imageVersion !== undefined) {
    const marker = join(vm.stage, "image-installed");
    const mise = join(vm.stage, "mise");
    const binary = "mise fixture\n";
    writeFileSync(marker, "");
    writeFileSync(mise, binary, { mode: 0o755 });
    stub("dpkg-query", 0, "", `echo 'installed ${host.imageVersion}'`);
    stub("python3", 0);
    const script = join(vm.stage, "run.sh");
    writeFileSync(
      script,
      readFileSync(script, "utf8")
        .replace("/var/lib/paws-runner-install/image-installed", marker)
        .replace("/usr/bin/python3", "python3")
        .replaceAll("/usr/local/bin/mise", mise)
        .replaceAll(MISE_SHA, createHash("sha256").update(binary).digest("hex")),
    );
  }
  for (const tool of ["rm", "tr", "tail", "mktemp", "awk", "sha256sum"])
    writeFileSync(
      join(bin, tool),
      `#!/bin/sh
exec ${Bun.which(tool)} "$@"
`,
      { mode: 0o755 },
    );
  const result = Bun.spawnSync(["/bin/sh", join(vm.stage, "run.sh")], { env: { PATH: bin } });
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  return {
    exitCode: result.exitCode,
    calls: read(log).replaceAll(vm.stage, "<stage>").trim().split("\n"),
    error: read(join(vm.stage, "install-error")),
    stdout: result.stdout.toString(),
  };
}

test("the run script reuses the pinned package and mise from a runner image", () => {
  const run = runInstall({ dockerd: true, aptGet: 100, runuser: 0, imageVersion: "1.4.0" });
  expect(run.exitCode).toBe(0);
  expect(run.calls).toContain(
    "python3 -I -B /usr/lib/paws-runner-package/deb-control.py prepare-vm",
  );
  expect(run.calls.some((call) => /^(apt-get |sh access=|curl )/.test(call))).toBe(false);
  const stale = runInstall({ dockerd: true, aptGet: 0, runuser: 0, imageVersion: "1.3.0" });
  expect(stale.calls).toContain("sh access=grant <stage>/install.sh --runner 1.4.0");
});

test("the run script installs docker.io when the image has no Docker Engine and grants Docker to the runner", () => {
  const run = runInstall({ dockerd: false, aptGet: 0, runuser: 0 });
  expect(run.calls.slice(0, 6)).toEqual([
    DPKG_CONFIGURE,
    "apt-get update",
    `${APT_INSTALL} docker.io`,
    "docker compose version",
    "sh access=grant <stage>/install.sh --runner 1.4.0",
    "runuser -u paws-runner -- docker --host unix:///run/paws-agent-docker/docker.sock info",
  ]);
  expect(run.calls[6]).toStartWith("curl ");
  expect(run.error).toBe("");
});

test("the run script keeps an installed Docker Engine and fails clearly when the runner's daemon never answers", () => {
  const run = runInstall({ dockerd: true, aptGet: 0, runuser: 1 });
  expect(run.exitCode).toBe(1);
  expect(run.calls.slice(0, 3)).toEqual([
    DPKG_CONFIGURE,
    "docker compose version",
    "sh access=grant <stage>/install.sh --runner 1.4.0",
  ]);
  expect(run.calls.filter((call) => call.startsWith("runuser ")).length).toBe(30);
  expect(run.calls.some((call) => call.startsWith("curl ") || call.startsWith("apt-get "))).toBe(
    false,
  );
  expect(run.error).toStartWith(
    "Docker for agent jobs is not working: paws-runner could not reach its rootless Docker daemon at /run/paws-agent-docker/docker.sock",
  );

  const apt = runInstall({ dockerd: false, aptGet: 100, runuser: 0 });
  expect(apt.exitCode).toBe(1);
  expect(apt.calls).toEqual([DPKG_CONFIGURE, "apt-get update"]);
  expect(apt.error).toStartWith("Could not install Docker Engine (the docker.io package)");
});

test.each(["docker-compose-v2", "docker-compose", "unavailable"] as const)(
  "the run script handles the %s Compose package with Docker Engine already installed",
  async (composePackage) => {
    const exe = setup();
    exe.scriptExec(VM, PROBE, { stdout: probe({}) });
    const stage = /^sudo install -d -o root -g root -m 0700 .*\/paws-bootstrap/;
    exe.scriptExec(VM, stage, {});
    scriptToken(exe);
    exe.scriptExec(VM, START_INSTALL, {});
    expect(await createRunnerBootstrap(options(exe)).startInstall(VM, TOKEN)).toBe("started");
    const stageCommand = commands(exe).find((command) => stage.test(command));
    expect(stageCommand).toBeDefined();
    const run = runInstall({ dockerd: true, aptGet: 0, runuser: 0, composePackage }, stageCommand!);
    const steps = [
      DPKG_CONFIGURE,
      "docker compose version",
      "apt-get update",
      `${APT_INSTALL} docker-compose-v2`,
      ...(composePackage === "docker-compose-v2" ? [] : [`${APT_INSTALL} docker-compose`]),
      "docker compose version",
      "sh access=grant <stage>/install.sh --runner 1.4.0",
    ];
    expect(run.calls.slice(0, steps.length)).toEqual(steps);
    expect(run.error).toBe("");
    const warning =
      "docker compose is not available on this distribution; agent jobs that need it will fail";
    expect(run.stdout.split("\n").filter((line) => line === warning)).toHaveLength(
      composePackage === "unavailable" ? 1 : 0,
    );
  },
);

test("installStatus reports bounded, redacted output from a failed runner installer", async () => {
  const exe = setup();
  const bootstrap = createRunnerBootstrap(options(exe));
  exe.scriptExec(VM, PROBE, { stdout: probe({}) });
  exe.scriptExec(VM, STAGE, {});
  scriptToken(exe);
  exe.scriptExec(VM, START_INSTALL, () => {
    const run = runInstall({
      dockerd: true,
      aptGet: 0,
      runuser: 0,
      installer: `echo '${"x".repeat(450)}'; echo 'apt failed with ${TOKEN}' >&2; exit 100`,
    });
    expect(run.exitCode).toBe(1);
    expect(run.calls).toEqual([
      DPKG_CONFIGURE,
      "docker compose version",
      "sh access=grant <stage>/install.sh --runner 1.4.0",
    ]);
    expect(Buffer.byteLength(run.error)).toBeLessThanOrEqual(400);
    expect(run.error).not.toContain(TOKEN);
    exe.scriptExec(VM, PROBE, {
      stdout: probe({ active: "failed", sub: "failed", error: run.error.trim() }),
    });
    return {};
  });
  expect(await bootstrap.startInstall(VM, TOKEN)).toBe("started");
  const error = await bootstrapError(bootstrap.installStatus(VM));
  expect(error.message).toMatch(
    /^ada-paws: the runner install failed: The runner installer failed: x+ apt failed with \[redacted\]$/,
  );
});

test("the VM's own openssl key receives the token, and a failed enroll still removes it", async () => {
  const vm = localVm();
  const exe = setup();
  exe.scriptExec(VM, /.*/, (command) => vm.run(command));
  const bootstrap = createRunnerBootstrap(options(exe));

  await bootstrap.stageToken(VM, TOKEN);
  const sent = commands(exe);
  expect(sent[0]).toBe(TOKEN_KEY);
  expect(sent[1]).toMatch(TOKEN_COMMAND);
  expect(sent.some((command) => command.includes(TOKEN))).toBe(false);
  expect(readFileSync(join(vm.stage, "enrollment-token"), "utf8")).toBe(TOKEN);
  expect(statSync(join(vm.stage, "enrollment-token")).mode & 0o777).toBe(0o600);
  expect(sent[1]).not.toContain("/dev/stdin");
  expect(existsSync(join(vm.stage, "token-key.pem"))).toBe(false);

  const error = await bootstrapError(bootstrap.enroll(VM));
  expect(error.step).toBe("enroll");
  expect(error.message).toBe("ada-paws: enrollment failed (exit 1): Runner command failed.");
  expect(existsSync(join(vm.stage, "enrollment-token"))).toBe(false);
});

test("a slow step starts detached, is polled in calls under 30 s, and reports its status and log", async () => {
  const exe = setup();
  exe.scriptExec(VM, STAGE, {});
  exe.scriptExec(VM, detachCommand("enroll", ENROLL), { stdout: "4242\n" });
  const log = "enrolling ada-paws\nRunner command failed. Cause: the token expired.\n";
  exe.scriptExec(VM, pollCommand("enroll"), [
    { stdout: "running\n" },
    { stdout: "running\n" },
    { stdout: "running\n" },
    { stdout: `exited 1\n${log}` },
  ]);
  const clock = fakeClock();
  const bootstrap = createRunnerBootstrap({ ...options(exe), provider: exe, clock });

  const error = await bootstrapError(bootstrap.enroll(VM));
  expect(error.step).toBe("enroll");
  expect(error.message).toBe(
    "ada-paws: enrollment failed (exit 1): enrolling ada-paws\nRunner command failed. Cause: the token expired.",
  );
  expect(commands(exe)).toEqual([
    STAGE,
    detachCommand("enroll", ENROLL),
    ...Array<string>(4).fill(pollCommand("enroll")),
  ]);
  for (const call of exe.calls) {
    expect(call.operation === "execVm" && call.timeoutMs).toBe(BOOTSTRAP_EXEC_TIMEOUT_MS);
  }
  expect(BOOTSTRAP_EXEC_TIMEOUT_MS).toBeLessThan(EXE_DEV_EXEC_LIMIT_MS);
  expect(clock.sleeps).toEqual([2_000, 2_000, 2_000, 2_000]);

  const paired = JSON.stringify({ paired: true, runnerId: "run_01", workspaceId: "ws_01" });
  exe.scriptExec(VM, pollCommand("enroll"), {
    stdout: `exited 0\nenrolling ada-paws\n${paired}\n`,
  });
  expect(await bootstrap.enroll(VM)).toEqual({ runnerId: "run_01", workspaceId: "ws_01" });
});

test("a detached step past its budget is stopped, and one that vanished says so", async () => {
  const exe = setup();
  exe.scriptExec(VM, detachCommand("runner-start", START_RUNNER), { stdout: "4242\n" });
  exe.scriptExec(VM, pollCommand("runner-start"), { stdout: "running\n" });
  exe.scriptExec(VM, stopCommand("runner-start"), {
    stdout: "Job for paws-runner.service is waiting\n",
  });
  const clock = fakeClock();
  const bootstrap = createRunnerBootstrap({ ...options(exe), provider: exe, clock });
  const late = await bootstrapError(bootstrap.startRunner(VM));
  expect(late).toMatchObject({ step: "start", timedOut: true });
  expect(late.message).toBe(
    "ada-paws: runner-start did not finish within 60 s and was stopped: Job for paws-runner.service is waiting",
  );
  expect(commands(exe).at(-1)).toBe(stopCommand("runner-start"));
  expect(clock.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(60_000);

  exe.scriptExec(VM, pollCommand("runner-start"), { stdout: "lost\nKilled\n" });
  const lost = await bootstrapError(bootstrap.startRunner(VM));
  expect(lost.timedOut).toBe(false);
  expect(lost.message).toBe("ada-paws: runner-start stopped without an exit status: Killed");

  exe.scriptExec(VM, detachCommand("runner-start", START_RUNNER), {
    exitCode: 1,
    stderr: "install: cannot create directory\n",
  });
  const unstarted = await bootstrapError(bootstrap.startRunner(VM));
  expect(unstarted.message).toBe(
    "ada-paws: could not start runner-start (exit 1): install: cannot create directory",
  );
});

const GUEST_SHELLS = ["dash", "bash"].filter((name) => Bun.which(name) !== null);

function detachedVm(shell: string) {
  const root = mkdtempSync(join(tmpdir(), "paws-detached-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const executable = (name: string, body: string) => {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  };
  executable("sh", `#!/bin/sh\nexec ${Bun.which(shell)} "$@"\n`);
  executable("sudo", '#!/bin/sh\nexec "$@"\n');
  executable("install", '#!/bin/sh\nfor a; do last=$a; done\nmkdir -p "$last"\n');
  const logs = join(root, "log");
  const run = (command: string) => {
    const result = Bun.spawnSync(
      ["sh", "-c", command.replaceAll("/var/log/paws-bootstrap", logs)],
      {
        env: { PATH: `${bin}:/usr/bin:/bin` },
      },
    );
    return { exitCode: result.exitCode, stdout: result.stdout.toString() };
  };
  const live = (pid: string) =>
    Bun.spawnSync(["ps", "-o", "stat=", "-g", pid.trim()])
      .stdout.toString()
      .split("\n")
      .filter((stat) => stat.trim() !== "" && !stat.startsWith("Z")).length;
  return { run, live };
}

async function until(check: () => boolean, attempts = 100): Promise<void> {
  for (let i = 0; i < attempts && !check(); i++) await Bun.sleep(50);
}

test("a detached step runs in the background on a real shell and its poll reads the status", async () => {
  expect(GUEST_SHELLS).toContain("dash");
  for (const shell of GUEST_SHELLS) {
    const vm = detachedVm(shell);
    const started = Date.now();
    const start = vm.run(detachCommand("enroll", "echo out; sleep 1.5; echo err >&2; exit 3"));
    expect(Date.now() - started).toBeLessThan(1_200);
    expect(start).toEqual({ exitCode: 0, stdout: expect.stringMatching(/^[1-9][0-9]*\n$/) });
    expect(vm.run(pollCommand("enroll")).stdout).toBe("running\n");
    let polled = "";
    await until(() => (polled = vm.run(pollCommand("enroll")).stdout).startsWith("exited"), 160);
    expect(polled).toBe("exited 3\nout\nerr\n");
  }

  for (const command of [
    detachCommand("enroll", ENROLL),
    pollCommand("enroll"),
    stopCommand("enroll"),
  ])
    expect(Bun.spawnSync(["/bin/sh", "-n", "-c", command]).exitCode).toBe(0);
});

test("stopping a detached step, or starting it again, ends its whole process group", async () => {
  const long = "sleep 30 & sleep 30; echo late";
  for (const shell of GUEST_SHELLS) {
    const vm = detachedVm(shell);
    const first = vm.run(detachCommand("tailnet-join", long)).stdout;
    await until(() => vm.live(first) >= 3);
    expect(vm.live(first)).toBeGreaterThanOrEqual(3);
    expect(vm.run(stopCommand("tailnet-join")).exitCode).toBe(0);
    await until(() => vm.live(first) === 0);
    expect(vm.live(first)).toBe(0);
    expect(vm.run(pollCommand("tailnet-join")).stdout).toBe("lost\n");

    const earlier = vm.run(detachCommand("tailnet-join", long)).stdout;
    await until(() => vm.live(earlier) >= 3);
    expect(vm.live(earlier)).toBeGreaterThanOrEqual(3);
    const retry = vm.run(detachCommand("tailnet-join", "echo again")).stdout;
    expect(retry).not.toBe(earlier);
    await until(() => vm.live(earlier) === 0);
    expect(vm.live(earlier)).toBe(0);
    let polled = "";
    await until(() => (polled = vm.run(pollCommand("tailnet-join")).stdout).startsWith("exited"));
    expect(polled).toBe("exited 0\nagain\n");
  }
});

test("sealing an image removes staged secrets and the tailnet identity, and refuses an enrolled VM", async () => {
  const sent: string[] = [];
  const exe = setup();
  const boot = createRunnerBootstrap({
    ...options(exe),
    network: { ...tailscalePlugin().join!, install: undefined },
    provider: {
      ...exe,
      execVm: async (_vm: string, command: string) => {
        sent.push(command);
        return {
          exitCode: 0,
          stdout: `LoadState=not-found\nVersion=installed ${RUNNER_VERSION}\nConfig=${CONFIG_SHA}\nMise=${MISE_SHA}\n`,
          stderr: "",
        };
      },
    },
  });
  await boot.sealImage(VM);
  const root = mkdtempSync(join(tmpdir(), "paws-seal-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "sudo"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    writeFileSync(
      join(bin, "systemctl"),
      `#!/bin/sh\n[ "$1" != is-enabled ] || [ -e ${root}/enabled ]\n`,
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "install"), '#!/bin/sh\nfor dir; do :; done\nmkdir -p "$dir"\n', {
      mode: 0o755,
    });
    const token = join(root, "var/lib/paws-bootstrap/enrollment-token");
    const node = join(root, "var/lib/tailscale/tailscaled.state");
    const requests = join(root, "var/lib/paws-runner/agent-requests.json");
    const checksum = join(root, "etc/paws-runner/agents.sha256");
    const fill = () => {
      for (const file of [token, node, requests, checksum]) {
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, "secret");
      }
    };
    const seal = () =>
      Bun.spawnSync(
        [
          "/bin/sh",
          "-c",
          sent
            .at(-1)!
            .replace(/\/(?:var\/lib|var\/log|(?:etc|run)\/paws-runner)\//g, (path) => root + path),
        ],
        { env: { PATH: `${bin}:/usr/bin:/bin` } },
      ).exitCode;
    fill();
    expect(seal()).toBe(0);
    expect([token, node, requests, checksum].filter((file) => existsSync(file))).toEqual([]);
    fill();
    writeFileSync(join(root, "enabled"), "");
    expect(seal()).toBe(3);
    expect(existsSync(node)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agents for an image go through the runner's installer, and one that fails stops the build", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-agents-"));
  try {
    const at = (text: string) =>
      text.replaceAll("/var/lib/", `${root}/`).replaceAll("/etc/", `${root}/etc/`);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const tool = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    tool("sudo", 'exec "$@"');
    // Why: The test isn't root, so the fake keeps the paths and leaves out the owners.
    tool(
      "install",
      'dir= up=; while [ $# -gt 0 ]; do case "$1" in -d) dir=1;; -D) up=1;; -o|-g|-m) shift;; *) set -- "$@"; break;; esac; shift; done\nif [ "$dir" ]; then mkdir -p "$@"; else [ -z "$up" ] || mkdir -p "$(dirname "$2")"; cp "$1" "$2"; fi',
    );
    tool(
      "systemctl",
      `[ "$*" = "start paws-runner-agents.service" ] && cp ${root}/next-status.json ${root}/paws-runner-agents/status.json`,
    );
    mkdirSync(join(root, "paws-bootstrap"));
    mkdirSync(join(root, "paws-runner-agents"));
    const exe = setup();
    const boot = createRunnerBootstrap({
      ...options(exe),
      provider: detaching({
        ...exe,
        execVm: async (_vm: string, command: string) => {
          if (command === PROBE)
            return {
              exitCode: 0,
              stdout: `Version=installed ${RUNNER_VERSION}\nConfig=${CONFIG_SHA}\nMise=${MISE_SHA}\n`,
              stderr: "",
            };
          expect(command.length).toBeLessThan(64 * 1024);
          const ran = Bun.spawnSync(["/bin/sh", "-c", at(command)], {
            env: { PATH: `${bin}:/usr/bin:/bin` },
          });
          return {
            exitCode: ran.exitCode,
            stdout: ran.stdout.toString(),
            stderr: ran.stderr.toString(),
          };
        },
      }),
    });
    const request = { id: "one", agent: "acme", version: "2.0.0", packages: ["x".repeat(59_000)] };
    const requests = JSON.stringify({ format: 1, agents: [request] });
    const answer = (receipt: object) =>
      writeFileSync(
        join(root, "next-status.json"),
        JSON.stringify({ format: 1, agents: { acme: { id: "one", ...receipt } } }),
      );
    answer({ status: "installed" });
    await boot.installAgents(VM, requests, 60_000);
    expect(readFileSync(join(root, "paws-runner/agent-requests.json"), "utf8")).toBe(requests);
    expect(readFileSync(join(root, "etc/paws-runner/agents.sha256"), "utf8")).toBe(
      createHash("sha256").update(requests).digest("hex") + "\n",
    );

    answer({ status: "failed", error: "npm did not answer" });
    const failed = await bootstrapError(boot.installAgents(VM, requests, 60_000));
    expect(failed.message).toContain("acme 2.0.0: npm did not answer");
    answer({ id: "an older request", status: "installed" });
    await expect(boot.installAgents(VM, requests, 60_000)).rejects.toThrow("not installed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("swap skips an active device or an unsupported kernel and never activates a file", () => {
  const body = ISSUE_SWAP_COMMAND.slice("sudo sh -c '".length, -1).replaceAll(`'\\''`, "'");
  expect(body).not.toContain("fstab");
  expect(body).not.toContain("paws-swap");
  expect(body).toContain("device=/dev/zram$id");
  expect(body.match(/^swapon .*$/gm)).toEqual(['swapon "$device"']);
  for (const active of ["existing", ""]) {
    const result = Bun.spawnSync([
      "sh",
      "-c",
      `swapon(){ echo "${active}"; }
modprobe(){ echo unsupported; return 1; }
${body.replace("/sys/class/zram-control", "/absent-control")}`,
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe(active ? "" : "unsupported");
  }
});
