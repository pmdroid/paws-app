import { providerCycles, providerFailure } from "./provider-events";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { throwawayEnvironment } from "../../../scripts/throwaway-environment";
import { createRunnerCaFixture } from "../../../test/local/runner-ca";
import {
  homeWithClaude,
  machineEnv,
  openPaws,
} from "../../../test/proofs/fixtures/standalone-paws";
import {
  insertQueuedItem,
  standaloneTeamId,
  issueVmByIdSteps,
  runnerStandingSteps,
  runnerHostVersionSteps,
  vmHostDisksSteps,
  issueVmAwakeIntervalsSteps,
} from "../../../src/db";
import {
  createHostIssueVmDriver,
  createIssueVmLifecycle,
  createIssueVmSweep,
  recordIssueVmSteps,
  requestIssueVmAsleepSteps,
  requestIssueVmAwakeSteps,
} from "../../../src/issue-vm";
import { DEFAULT_ISSUE_VM } from "../../../src/issue-vm/resources";
import { eligibleRunnersSteps } from "../../../src/runner-placement";
import { ulid } from "../../../src/core";

assert(
  process.env.PAWS_TEST_VM_IMAGE,
  "Set PAWS_TEST_VM_IMAGE to the verified raw Paws issue VM image",
);
const image = resolve(process.env.PAWS_TEST_VM_IMAGE);
assert(/^[A-Za-z0-9_.-]+\.raw$/.test(basename(image)) && !image.includes(","));
const { memoryGb } = DEFAULT_ISSUE_VM;
const lib = "/var/lib/paws-issue-vm/host";
const entry = import.meta.dir;
const evidence =
  process.argv[2] === "--drive" ? process.argv[3]! : mkdtempSync(join(tmpdir(), "paws-provider-"));
const phases: string[] = [];
const receipt: Record<string, unknown> = {
  phases,
  memoryGb,
  image: basename(image),
};
function record(phase: string) {
  phases.push(phase);
  console.log("Provider", phase);
  writeFileSync(join(evidence, "provider.json"), JSON.stringify(receipt, null, 2));
}

/* Why: The sealed image has no qemu-img and the disposable host has no network to install it from,
 * so this machine's copy goes along with the libraries and the loader it was built for.
 */
function copyProgram(program: string, folder: string) {
  mkdirSync(folder);
  const linked = execFileSync("ldd", [program], { encoding: "utf8" });
  const libraries = [...linked.matchAll(/(?:=> |^\s*)(\/\S+) \(0x/gm)].map(([, path]) => path!);
  const loader = libraries.find((path) => /^ld-linux/.test(basename(path)));
  assert(loader, "No loader found for " + program);
  for (const path of [program, ...libraries]) copyFileSync(path, join(folder, basename(path)));
  chmodSync(join(folder, basename(loader)), 0o755);
  writeFileSync(join(folder, "loader"), basename(loader));
}

async function drive(root: string) {
  const seed = join(root, "seed");
  mkdirSync(seed);
  const exec = (cmd: string, ...args: string[]) =>
    execFileSync(cmd, args, { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  const write = (file: string, data: string) =>
    writeFileSync(join(seed, file), data, { mode: 0o600 });
  record("prepare");
  exec("tar", "--sparse", "-cf", "guest.tar", "-C", dirname(image), "--", basename(image));
  for (const file of new Bun.Glob("paws-issue-vm*").scanSync("deploy/issue-vm"))
    copyFileSync(join("deploy/issue-vm", file), join(seed, file));
  for (const path of [
    "deploy/issue-vm/vm.sh",
    join(entry, "provider-host.sh"),
    lib + "/cloud-hypervisor",
    lib + "/firmware.fd",
    "/usr/bin/mcopy",
  ])
    copyFileSync(path, join(seed, basename(path)));
  copyFileSync(process.execPath, join(seed, "bun"));
  copyProgram("/usr/bin/qemu-img", join(seed, "qemu-img"));
  const built = await Bun.build({ entrypoints: [join(entry, "provider-host.ts")], target: "bun" });
  assert(built.success, String(built.logs));
  await Bun.write(join(seed, "host.js"), built.outputs[0]!);
  write("meta-data", "instance-id: provider-test\n");
  write(
    "network-config",
    'version: 2\nethernets:\n  id0:\n    match: {name: "en*"}\n    dhcp4: true\n',
  );
  write(
    "user-data",
    "#!/bin/bash\nmkdir -m700 /root/provider && mount -o ro -L cidata /root/provider && bash /root/provider/provider-host.sh\n",
  );
  exec("qemu-img", "create", "-q", "-f", "qcow2", "-F", "raw", "-b", image, "host.qcow2", "96G");
  const env = machineEnv(root, await homeWithClaude(root), process.env.PATH!);
  const ca = createRunnerCaFixture(join(root, "provider-ca"), "IP:10.0.2.100");
  const server = ca.issue("server");
  const ports = [env.PAWS_RUNNER_ENROLLMENT_PORT];
  const app = await openPaws({
    ...env,
    PAWS_ROLE: "web",
    PAWS_TLS_KEY_PATH: server.keyPath,
    PAWS_TLS_CERT_PATH: server.certPath,
    PAWS_RUNNER_CA_PATH: ca.caPath,
    PAWS_RUNNER_ENROLLMENT_URL: "https://10.0.2.100:" + ports[0],
  });
  const store = app.paws.store;
  const drivers = { host: createHostIssueVmDriver({ store }) };
  const lifecycle = createIssueVmLifecycle(store, { drivers });
  let host: Bun.Subprocess | undefined;
  const until = async <T>(phase: string, look: () => Promise<T>, limit = 300000) => {
    record(phase);
    const deadline = Date.now() + limit;
    for (;;) {
      assert(
        host?.exitCode === null && host.signalCode === null,
        "Disposable VM host exited early",
      );
      const events = readFileSync(join(root, "events"), "utf8");
      for (const match of events.matchAll(/PAWS (disk|host|enrolled)\b/g)) {
        if (!phases.includes(match[1]!)) record(match[1]!);
      }
      const failure = providerFailure(events, readFileSync(join(root, "boot"), "utf8"));
      if (failure) {
        receipt.failure = failure;
        throw Error(failure);
      }
      const found = await look();
      if (found) return found;
      assert(Date.now() < deadline, "Timed out during " + phase);
      await wait(1000);
    }
  };
  try {
    const name = "Disposable VM host";
    const offer = await app.send("/api/runners/enrollments", { name, kind: "vm_host" });
    write("config.json", JSON.stringify(offer.config));
    write("enrollment", offer.token);
    exec("genisoimage", "-quiet", "-o", "seed.iso", "-V", "cidata", "-J", "-r", "seed");
    const forwards = ports.map(
      (port) => "guestfwd=tcp:10.0.2.100:" + port + "-cmd:/usr/bin/nc 127.0.0.1 " + port,
    );
    writeFileSync(join(root, "events"), "");
    writeFileSync(join(root, "boot"), "");
    host = Bun.spawn(
      [
        "qemu-system-x86_64",
        "-machine",
        "q35,accel=kvm",
        "-cpu",
        "host",
        "-m",
        memoryGb + 3 + "G",
        "-smp",
        "4",
        "-smbios",
        "type=1,product=paws-provider-proof",
        "-nodefaults",
        "-no-reboot",
        "-display",
        "none",
        "-serial",
        "file:boot",
        "-serial",
        "file:events",
        "-nic",
        "user,model=virtio-net-pci,restrict=on," + forwards.join(","),
        "-drive",
        "if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd",
        "-drive",
        "if=virtio,format=qcow2,file=host.qcow2",
        "-drive",
        "if=virtio,format=raw,readonly=on,file=seed.iso",
        "-drive",
        "if=virtio,format=raw,readonly=on,file=guest.tar",
      ],
      { cwd: root, stderr: "inherit" },
    );
    const machine = await until("host enrollment", async () => {
      const { runners } = (await (await app.request("/api/runners")).json()) as {
        runners: { id: string; name: string }[];
      };
      return runners.find((r) => r.name === name);
    });
    receipt.hostRunnerId = machine.id;
    await app.send("/api/runners/" + machine.id + "/status", { status: "active" });
    const item = await insertQueuedItem(store, { id: ulid(), now: Date.now() });
    const request = {
      workspaceId: app.session.workspaceId,
      itemId: item.id,
      memberUserId: app.session.userId,
      provider: "host",
      hostRunnerId: machine.id,
    } as const;
    const id = await store.transaction((q) =>
      recordIssueVmSteps(q, { ...request, now: Date.now() }),
    );
    receipt.vm = id;
    receipt.item = item.id;
    const row = () => store.run((q) => issueVmByIdSteps(q, id));
    async function advance(state: "awake" | "asleep") {
      return until(state, async () => {
        // Invariant: Paws puts a VM to sleep only once its runner reports that no sign-in is left.
        await lifecycle.start(id);
        const vm = await row();
        assert(vm && vm.state !== "failed");
        return vm.state === state ? vm : undefined;
      });
    }
    const awake = await advance("awake");
    const runner = awake.runnerId;
    assert(runner);
    receipt.runner = runner;
    const standing = () => store.run((q) => runnerStandingSteps(q, runner));
    const heartbeat = (at: number) =>
      until("heartbeat", async () => {
        const live = await standing();
        return (
          live?.lastSeenAt && live.lastSeenAt > at && live.status === "active" && live.lastSeenAt
        );
      });
    receipt.firstSeen = await heartbeat(0);
    const version = await until(
      "version",
      () => store.run((q) => runnerHostVersionSteps(q, runner)),
      60000,
    );
    receipt.version = version;
    async function eligibility() {
      const runners = await store.run((q) =>
        eligibleRunnersSteps(q, {
          workspaceId: request.workspaceId,
          teamId: standaloneTeamId(request.workspaceId),
          ownerUserId: request.memberUserId,
          purpose: "work",
        }),
      );
      const guest = runners.find((r) => r.id === runner);
      assert(guest);
      if (guest.diskFull) receipt.diskFull = guest.diskFull;
      return guest.reason;
    }
    const initial = await eligibility();
    receipt.beforeSleep = initial;
    const sleep = async () => {
      assert(
        await store.transaction((q) =>
          requestIssueVmAsleepSteps(q, { itemId: item.id, now: Date.now() }),
        ),
      );
      const asleep = await advance("asleep");
      assert((await store.run((q) => vmHostDisksSteps(q, machine.id)))?.disks.includes(id));
      return asleep;
    };
    await sleep();
    const at = Date.now();
    const wake = await store.transaction((q) =>
      requestIssueVmAwakeSteps(q, { ...request, now: at }),
    );
    assert(wake.ok && wake.vm.id === id);
    assert.equal((await advance("awake")).runnerId, runner);
    receipt.resumed = await heartbeat(at);
    const resumed = await eligibility();
    receipt.afterWake = resumed;
    const asleep = await sleep();
    record("delete");
    const sweep = createIssueVmSweep(store, { drivers, now: () => asleep.stateAt + 3600001 });
    try {
      await sweep();
    } finally {
      await sweep.stop();
    }
    assert.equal((await row())?.state, "deleted");
    assert((await standing())?.revokedAt);
    assert.deepEqual((await store.run((q) => vmHostDisksSteps(q, machine.id)))?.disks, []);
    const intervals = await store.run((q) =>
      issueVmAwakeIntervalsSteps(q, {
        workspaceId: app.session.workspaceId,
        from: 0,
        to: Date.now() + 1,
      }),
    );
    assert.equal(intervals.length, 2);
    assert(intervals.every((i) => i.provider === "host" && i.endedAt && i.endedAt >= i.startedAt));
    receipt.intervals = intervals.length;
    receipt.cycles = providerCycles(readFileSync(join(root, "events"), "utf8"), id);
    receipt.revoked = true;
    receipt.diskRemoved = true;
    record("runner compatibility");
    assert(
      basename(image).includes("-runner-" + version + "-"),
      "Guest runner " + version + " is not the runner in the image name",
    );
    assert.equal(initial, "issue-vm");
    assert.equal(resumed, "issue-vm");
  } finally {
    if (host) {
      host.kill();
      await host.exited;
    }
    await lifecycle.stop();
    await app.paws.stop();
  }
}
if (process.argv[2] === "--drive") {
  assert.equal(process.pid, 1, "Run the provider proof through its isolated launcher");
  const root = process.env.PAWS_VERIFY_ROOT;
  assert(root && process.env.PAWS_HOME === join(root, "home", ".paws"));
  try {
    await drive(root);
    record("passed");
  } catch (error) {
    receipt.failedDuring = phases.at(-1);
    record("failed");
    throw error;
  }
} else {
  const { root, env } = throwawayEnvironment();
  console.log("Evidence", evidence, "root", root);
  try {
    const child = Bun.spawn(
      [
        "unshare",
        "--user",
        "--map-current-user",
        "--keep-caps",
        "--net",
        "--pid",
        "--fork",
        "--kill-child",
        "--mount-proc",
        "/bin/sh",
        "-ec",
        '/usr/sbin/ip link set lo up && exec "$@"',
        "provider",
        process.execPath,
        "--no-env-file",
        import.meta.path,
        "--drive",
        evidence,
      ],
      {
        env: { ...env, PAWS_TEST_VM_IMAGE: image },
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    const interrupt = () => child.kill("SIGKILL");
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    try {
      const code = await child.exited;
      process.exitCode = child.signalCode ? 1 : code;
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
