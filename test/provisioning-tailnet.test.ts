import { tailscalePlugin } from "./network-fixture";
import { PINNED_TAILSCALE } from "../packages/plugin-tailscale/src/join";
import { expect, test } from "bun:test";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import {
  BOOTSTRAP_AUTHKEY_FILE,
  BOOTSTRAP_NETWORK_KEY,
  BootstrapError,
  createRunnerBootstrap,
  type RunnerBootstrapOptions,
} from "../src/provisioning";
import { createFakeExeDev, type FakeExeDev } from "./fake-exe-dev";
import { detaching, fakeClock } from "./provisioning-detached";

const VM = "ada-paws";
const AUTHKEY = "tskey-auth-kAbCdEf1CNTRL-0123456789abcdefGHIJKLmnopqrstuv";
const PAWS = "https://agentbox.wg.internal:8787";
const KEY = generateKeyPairSync("rsa", { modulusLength: 3072 });
const PUBLIC_PEM = KEY.publicKey.export({ type: "spki", format: "pem" }).toString();

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const JOIN = new RegExp(
  `^printf '%s' '([A-Za-z0-9+/=]+)' \\| sudo bash -c 'set -o pipefail; umask 077; rm -f ${escape(BOOTSTRAP_AUTHKEY_FILE)}\\.part && base64 -d \\| openssl pkeyutl -decrypt -inkey ${escape(BOOTSTRAP_NETWORK_KEY)} `,
);

type Vm = {
  version: string;
  backend: string;
  daemon: boolean;
  startable: boolean;
  starts: number;
  authFile: boolean;
  joins: string[];
  upExit: number;
  upOutput: string;
  reachExit: number;
  resolveExit: number;
};

function simulate(state: Partial<Vm> = {}): { exe: FakeExeDev; vm: Vm } {
  const vm: Vm = {
    version: "",
    backend: "",
    daemon: false,
    startable: true,
    starts: 0,
    authFile: false,
    joins: [],
    upExit: 0,
    upOutput: `backend error: unexpected response for ${AUTHKEY}\n`,
    reachExit: 0,
    resolveExit: 0,
    ...state,
  };
  const exe = createFakeExeDev();
  exe.addVm(VM);
  exe.scriptExec(VM, /tailscale version/, () => ({
    stdout: `Version=${vm.version}\n${vm.daemon ? status(vm) : ""}`,
  }));
  exe.scriptExec(VM, /pkgs\.tailscale\.com/, () => {
    vm.version = PINNED_TAILSCALE.amd64.version;
    vm.backend = vm.backend || "NeedsLogin";
    vm.daemon = true;
    return {};
  });
  exe.scriptExec(VM, /systemctl enable --now tailscaled\.service/, () => {
    vm.starts += 1;
    if (vm.startable) vm.daemon = true;
    if (vm.daemon) return { stdout: `${status(vm)}\n` };
    return {
      exitCode: 4,
      stderr: `${"tailscaled[812]: wgengine: router: ".repeat(30)}\n${STOPPED}\n`,
    };
  });
  exe.scriptExec(VM, new RegExp(`${escape(BOOTSTRAP_NETWORK_KEY)} -pubout$`), (command) => {
    if (command.includes(`rm -f ${BOOTSTRAP_NETWORK_KEY} ${BOOTSTRAP_AUTHKEY_FILE}`))
      vm.authFile = false;
    return { stdout: PUBLIC_PEM };
  });
  exe.scriptExec(VM, JOIN, (command) => {
    const [joined, cleanup] = command.split("; code=$?; ");
    vm.joins.push(decrypt(command));
    if (joined!.includes(`mv -f ${BOOTSTRAP_AUTHKEY_FILE}.part ${BOOTSTRAP_AUTHKEY_FILE}`))
      vm.authFile = true;
    const up = joined!.includes(`--auth-key=file:${BOOTSTRAP_AUTHKEY_FILE}`) ? vm.upExit : 1;
    if (up === 0) vm.backend = "Running";
    if (cleanup?.startsWith(`sudo rm -f ${BOOTSTRAP_AUTHKEY_FILE} `)) vm.authFile = false;
    return up === 0 ? {} : { exitCode: up, stderr: vm.upOutput };
  });
  exe.scriptExec(VM, /\/health'/, () =>
    vm.reachExit === 0
      ? {}
      : {
          exitCode: vm.reachExit,
          stderr: "cannot resolve agentbox.wg.internal\n",
        },
  );
  exe.scriptExec(VM, /apt-get install -y .* systemd-resolved/, () => ({}));
  exe.scriptExec(VM, /getent hosts probe\.localhost/, () =>
    vm.resolveExit === 0
      ? {}
      : { exitCode: vm.resolveExit, stderr: "probe.localhost resolved to nothing, not loopback\n" },
  );
  return { exe, vm };
}

const STOPPED = "     Active: failed (Result: exit-code) since Sun 2026-10-25 18:19:02 UTC";

function status(vm: Vm): string {
  return JSON.stringify({ BackendState: vm.backend || "NeedsLogin" });
}

function decrypt(command: string): string {
  const ciphertext = JOIN.exec(command)?.[1];
  if (ciphertext === undefined) throw new Error(`not a join command: ${command}`);
  return privateDecrypt(
    { key: KEY.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(ciphertext, "base64"),
  ).toString("utf8");
}

function options(
  exeDev: FakeExeDev,
  authKey: () => string | null = () => AUTHKEY,
): RunnerBootstrapOptions {
  return {
    provider: detaching(exeDev),
    clock: fakeClock(),
    runnerVersion: "1.4.0",
    installer: "#!/bin/sh\n",
    mise: { version: "2026.10.18", sha256: "0".repeat(64) },
    controlPlaneUrl: PAWS,
    serverCa: null,
    network: tailscalePlugin(authKey).join,
  };
}

function commands(exe: FakeExeDev): string[] {
  return exe.calls.flatMap((call) => (call.operation === "execVm" ? [call.command] : []));
}

async function bootstrapError(promise: Promise<unknown>): Promise<BootstrapError> {
  const error = await promise.then(
    () => null,
    (value: unknown) => value,
  );
  expect(error).toBeInstanceOf(BootstrapError);
  return error as BootstrapError;
}

test("preview VMs join with the chosen tag, including when Paws has a public URL", async () => {
  const { exe } = simulate();
  const config = options(exe);
  config.controlPlaneUrl = "https://paws.example.test";
  config.previewTag = async (vm) => (vm === VM ? "tag:paws-vm" : null);
  expect(await createRunnerBootstrap(config).joinNetwork(VM)).toBe("joined");
  expect(commands(exe).some((line) => line.includes("--advertise-tags=tag:paws-vm"))).toBe(true);
  const missing = options(exe, () => null);
  missing.previewTag = config.previewTag;
  expect((await bootstrapError(createRunnerBootstrap(missing).joinNetwork(VM))).message).toContain(
    "preauthorized",
  );
});
test("a fresh VM installs the pinned Tailscale, sets up systemd-resolved, joins, then checks it reaches Paws", async () => {
  const { exe, vm } = simulate();
  expect(await createRunnerBootstrap(options(exe)).joinNetwork(VM)).toBe("joined");
  const sent = commands(exe);
  expect(sent).toHaveLength(8);
  expect(sent[0]).toContain("tailscale version");
  expect(sent[1]).toContain(
    `https://pkgs.tailscale.com/stable/tailscale_${PINNED_TAILSCALE.amd64.version}_amd64.tgz`,
  );
  expect(sent[1]).toContain(PINNED_TAILSCALE.amd64.sha256);
  expect(sent[1]).toContain("sha256sum --strict --check -");
  expect(sent[1]).not.toMatch(/\| *(sudo )?sh\b/);
  expect(sent[1]!.indexOf("sha256sum")).toBeLessThan(sent[1]!.indexOf("tar -xzf"));
  expect(sent[2]).toContain("DNS=%s");
  expect(sent[2]).toContain("169.254.169.254");
  expect(sent[2]).toContain("/etc/systemd/resolved.conf.d/paws-upstream.conf");
  const install =
    "apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold systemd-resolved";
  expect(sent[2]).toContain(
    "DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true\n" +
      "  export DEBIAN_FRONTEND=noninteractive\n" +
      "  apt-get update\n" +
      `  ${install}`,
  );
  expect(sent[2]!.indexOf("paws-upstream.conf")).toBeLessThan(sent[2]!.indexOf(install));
  expect(sent[2]).toContain("ln -sfn ../run/systemd/resolve/stub-resolv.conf /etc/resolv.conf");
  expect(sent[2]).toContain("systemctl restart tailscaled.service");
  expect(sent[3]).toContain("systemctl enable --now tailscaled.service");
  expect(sent[4]).toMatch(/tailnet-key\.pem -pubout$/);
  expect(sent[5]).toMatch(JOIN);
  expect(sent[5]).toContain(`--auth-key=file:${BOOTSTRAP_AUTHKEY_FILE} --hostname='ada-paws'`);
  expect(sent[5]).toContain(
    `> ${BOOTSTRAP_AUTHKEY_FILE}.part && mv -f ${BOOTSTRAP_AUTHKEY_FILE}.part ${BOOTSTRAP_AUTHKEY_FILE}`,
  );
  expect(sent[5]).not.toContain("/dev/stdin");
  expect(sent[6]).toContain("host='agentbox.wg.internal'");
  expect(sent[6]).toContain("url='https://agentbox.wg.internal:8787/health'");
  expect(sent[7]).toContain("getent hosts probe.localhost");
  expect(sent[7]).toContain("github.com");
  expect(sent[7]).toContain("agentbox.wg.internal");
  expect(vm.backend).toBe("Running");
});

test("a Paws at a plain http address on the tailnet is checked over HTTP, with no TLS", async () => {
  const { exe } = simulate();
  const plain = { ...options(exe), controlPlaneUrl: "http://agentbox.wg.internal:8789" };
  expect(await createRunnerBootstrap(plain).joinNetwork(VM)).toBe("joined");
  const reach = commands(exe)[6]!;
  expect(reach).toContain("url='http://agentbox.wg.internal:8789/health'");
  expect(reach).toContain("curl --proto '=http' -sS");
  expect(reach).not.toContain("tlsv1.2");
});

test("the TLS reach check keeps HTTPS only", async () => {
  const { exe } = simulate();
  await createRunnerBootstrap(options(exe)).joinNetwork(VM);
  expect(commands(exe)[6]).toContain("curl --proto '=https' --tlsv1.2 -sS");
});

test("a boat VM keeps its own systemd-resolved: the join skips the exe.dev resolver setup", async () => {
  const { exe, vm } = simulate();
  const boat = options(exe);
  const bootstrap = createRunnerBootstrap({ ...boat, provider: { ...boat.provider, id: "boat" } });
  expect(await bootstrap.joinNetwork(VM)).toBe("joined");
  const sent = commands(exe);
  expect(sent).toHaveLength(7);
  expect(sent.some((command) => command.includes("169.254.169.254"))).toBe(false);
  expect(sent[6]).toContain("getent hosts probe.localhost");
  expect(vm.backend).toBe("Running");
});

test("a VM that cannot resolve probe.localhost fails the tailnet step with the check's output", async () => {
  const { exe } = simulate({ resolveExit: 3 });
  const error = await bootstrapError(createRunnerBootstrap(options(exe)).joinNetwork(VM));
  expect(error.step).toBe("network");
  expect(error.message).toBe(
    "ada-paws: network: the VM cannot resolve *.localhost names (exit 3): probe.localhost resolved to nothing, not loopback",
  );
});

test("the auth key crosses no command line, only its ciphertext for the VM's key", async () => {
  const { exe, vm } = simulate();
  await createRunnerBootstrap(options(exe)).joinNetwork(VM);
  const sent = commands(exe);
  expect(sent.filter((command) => command.includes(AUTHKEY))).toEqual([]);
  expect(sent.filter((command) => command.includes("tskey-"))).toEqual([]);
  const encrypted = sent.filter((command) => JOIN.test(command));
  expect(encrypted).toHaveLength(1);
  expect(vm.joins).toEqual([AUTHKEY]);
});

test("the auth key file is removed after the join, whether it succeeded or failed", async () => {
  const ok = simulate();
  await createRunnerBootstrap(options(ok.exe)).joinNetwork(VM);
  expect(ok.vm.joins).toHaveLength(1);
  expect(ok.vm.authFile).toBe(false);

  const failed = simulate({ upExit: 1 });
  const error = await bootstrapError(createRunnerBootstrap(options(failed.exe)).joinNetwork(VM));
  expect(failed.vm.joins).toHaveLength(1);
  expect(failed.vm.authFile).toBe(false);
  expect(error.step).toBe("network");
  expect(error.message).toContain("network: tailnet-join failed (exit 1)");
  expect(error.join).toBe("failed");
  expect(error.message).not.toContain(AUTHKEY);
  expect(error.message).toContain("[redacted]");
});

test("an expired or revoked auth key fails the tailnet step with how to replace it", async () => {
  const { exe } = simulate({
    upExit: 1,
    upOutput: `backend error: invalid key: API key does not exist ${AUTHKEY}\n`,
  });
  const error = await bootstrapError(createRunnerBootstrap(options(exe)).joinNetwork(VM));
  expect(error.step).toBe("network");
  expect(error.message).toBe(
    "ada-paws: network credential rejected. An admin can replace it under Workspace › Plugins.",
  );
  expect(error.join).toBe("rejected");
});

test("a key that is not pre-approved fails the tailnet step with how to approve the VM", async () => {
  const { exe } = simulate({
    upExit: 1,
    upOutput:
      "To approve your machine, visit (as admin):\n\n\thttps://login.tailscale.com/admin\n\nbackend error: Machine is not yet approved by tailnet admin\n",
  });
  const error = await bootstrapError(createRunnerBootstrap(options(exe)).joinNetwork(VM));
  expect(error.step).toBe("network");
  expect(error.message).toBe("ada-paws: the VM is waiting for network approval.");
  expect(error.join).toBe("unapproved");
});

test("Direct only checks reach and names and never invokes a network client", async () => {
  const { exe } = simulate();
  const { network: _, ...direct } = options(exe);
  expect(await createRunnerBootstrap(direct).joinNetwork(VM)).toBe("skipped");
  expect(commands(exe)).toHaveLength(2);
  expect(commands(exe)[0]).toContain("/health");
  expect(commands(exe)[1]).toContain("probe.localhost");
  expect(commands(exe).join(" ")).not.toContain("tailscale");
});
test("a plugin cannot inline the credential in its command", async () => {
  const { exe } = simulate();
  const config = options(exe);
  config.network = {
    ...config.network!,
    steps: () => [
      { name: "unsafe", timeoutMs: 100, command: "unsafe " + AUTHKEY, usesSecret: true },
    ],
  };
  const error = await bootstrapError(createRunnerBootstrap(config).joinNetwork(VM));
  expect(error.message).toContain("Refusing");
  expect(JSON.stringify(exe.calls) + error.message).not.toContain(AUTHKEY);
});
test("a re-run on a joined VM only checks that it still reaches Paws", async () => {
  const { exe, vm } = simulate();
  const bootstrap = createRunnerBootstrap(options(exe));
  expect(await bootstrap.joinNetwork(VM)).toBe("joined");
  const before = commands(exe).length;
  expect(await bootstrap.joinNetwork(VM)).toBe("member");
  const again = commands(exe).slice(before);
  expect(again).toHaveLength(4);
  expect(again[0]).toContain("tailscale version");
  expect(again[1]).toContain("systemd-resolved");
  expect(again[2]).toContain("/health'");
  expect(again[3]).toContain("probe.localhost");
  expect(vm.joins).toHaveLength(1);
});

test("a pinned Tailscale with a stopped daemon starts tailscaled, then joins, without reinstalling", async () => {
  const { exe, vm } = simulate({ version: PINNED_TAILSCALE.amd64.version, backend: "NeedsLogin" });
  expect(await createRunnerBootstrap(options(exe)).joinNetwork(VM)).toBe("joined");
  const sent = commands(exe);
  expect(sent.filter((command) => command.includes("pkgs.tailscale.com"))).toEqual([]);
  expect(sent).toHaveLength(7);
  expect(sent[0]).toContain("tailscale version");
  expect(sent[1]).toContain("systemd-resolved");
  expect(sent[2]).toContain("systemctl enable --now tailscaled.service");
  expect(sent[2]).toContain("status --json");
  expect(sent[3]).toMatch(/tailnet-key\.pem -pubout$/);
  expect(sent[4]).toMatch(JOIN);
  expect(sent[5]).toContain("/health'");
  expect(vm.starts).toBe(1);
  expect(vm.daemon).toBe(true);
  expect(vm.joins).toEqual([AUTHKEY]);
  expect(vm.backend).toBe("Running");
});

test("a daemon that comes back logged in after a reboot is a member and gets no join", async () => {
  const { exe, vm } = simulate({ version: PINNED_TAILSCALE.amd64.version, backend: "Running" });
  expect(await createRunnerBootstrap(options(exe)).joinNetwork(VM)).toBe("member");
  expect(vm.starts).toBe(1);
  expect(vm.joins).toEqual([]);
  expect(commands(exe).at(-2)).toContain("/health'");
});

test("a tailscaled that never answers fails clearly and the auth key is never staged", async () => {
  const { exe, vm } = simulate({ version: PINNED_TAILSCALE.amd64.version, startable: false });
  const error = await bootstrapError(createRunnerBootstrap(options(exe)).joinNetwork(VM));
  expect(error.step).toBe("network");
  const prefix = "ada-paws: network: tailscaled-start failed (exit 4): ";
  expect(error.message.startsWith(prefix)).toBe(true);
  const detail = error.message.slice(prefix.length);
  expect(detail.length).toBeLessThanOrEqual(300);
  expect(detail).toEndWith(STOPPED.trim());
  expect(error.message).not.toContain(AUTHKEY);
  const sent = commands(exe);
  expect(sent).toHaveLength(3);
  expect(sent.filter((command) => command.includes(BOOTSTRAP_NETWORK_KEY))).toEqual([]);
  expect(vm.joins).toEqual([]);
  expect(vm.authFile).toBe(false);
});

test("a VM that cannot reach Paws after the join is a clear tailnet failure", async () => {
  const { exe } = simulate({ reachExit: 2 });
  const error = await bootstrapError(createRunnerBootstrap(options(exe)).joinNetwork(VM));
  expect(error.step).toBe("network");
  expect(error.message).toBe(
    "ada-paws: network: the VM cannot reach this Paws at https://agentbox.wg.internal:8787 (exit 2): cannot resolve agentbox.wg.internal",
  );
  expect(error.unreachable).toBe(true);
});

test("an auth key that is not a Tailscale key is refused before staging", async () => {
  for (const key of ["not-a-key", `${AUTHKEY}'; reboot`, `${AUTHKEY}\n`]) {
    const { exe } = simulate();
    const error = await bootstrapError(
      createRunnerBootstrap(options(exe, () => key)).joinNetwork(VM),
    );
    expect(error.step).toBe("network");
    expect(error.message).toContain("network credential");
    expect(error.message).not.toContain(key);
    expect(commands(exe).join(" ")).not.toContain(key);
  }
});

test("a private Paws CA is trusted by the reach check rather than skipped", async () => {
  const { exe } = simulate();
  const ca = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
  await createRunnerBootstrap({ ...options(exe), serverCa: ca }).joinNetwork(VM);
  const reach = commands(exe).find((command) => command.includes("/health'"))!;
  expect(reach).toContain('--cacert "$ca"');
  expect(reach).not.toContain("--insecure");
});

test("with a key source that mints, the join asks for a key for this VM only when it has to join", async () => {
  const asked: string[] = [];
  const minting = (exe: FakeExeDev) => {
    const given = options(exe);
    return {
      ...given,
      network: {
        ...given.network!,
        configured: async () => true,
        credential: async ({ name: vm }: { name: string }) => {
          asked.push(vm);
          return AUTHKEY;
        },
      },
    };
  };
  const member = simulate({
    version: PINNED_TAILSCALE.amd64.version,
    backend: "Running",
    daemon: true,
  });
  expect(await createRunnerBootstrap(minting(member.exe)).joinNetwork(VM)).toBe("member");
  expect(asked).toEqual([]);
  const fresh = simulate();
  expect(await createRunnerBootstrap(minting(fresh.exe)).joinNetwork(VM)).toBe("joined");
  expect(asked).toEqual([VM]);
  expect(decrypt(commands(fresh.exe).find((command) => JOIN.test(command))!)).toBe(AUTHKEY);
});

test("a key source that is not configured skips joining and still checks reach", async () => {
  const { exe } = simulate();
  const given = options(exe);
  const bootstrap = createRunnerBootstrap({
    ...given,
    network: { ...given.network!, configured: async () => false, credential: async () => AUTHKEY },
  });
  expect(await bootstrap.joinNetwork(VM)).toBe("skipped");
  expect(commands(exe)).toHaveLength(2);
});

test("a refusal from the key source fails the tailnet step with its message and a rejected join", async () => {
  const { exe } = simulate();
  const given = options(exe);
  const refusal = Object.assign(new Error("Tailscale would not make an auth key."), {
    name: "TailnetKeyError",
    join: "rejected" as const,
  });
  const bootstrap = createRunnerBootstrap({
    ...given,
    network: {
      ...given.network!,
      configured: async () => true,
      credential: () => Promise.reject(refusal),
    },
  });
  const error = await bootstrapError(bootstrap.joinNetwork(VM));
  expect(error.message).toBe("Could not obtain a network credential.");
  expect(error.join).toBe("rejected");
});
