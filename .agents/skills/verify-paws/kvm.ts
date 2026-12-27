import { connect, type Server } from "node:net";
import { guestBubblewrap } from "./programs";
import { forward } from "./kvm-proxy";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { FakeStep } from "../../../src/acp/testing/script";
import {
  issueVmAwakeIntervalsSteps,
  issueVmByIdSteps,
  runnerStandingSteps,
  type Db,
} from "../../../src/db";
import {
  createHostIssueVmDriver,
  createIssueVmSweep,
  issueVmSpendSteps,
} from "../../../src/issue-vm";
import {
  createFakeIssueVmDiskHelper,
  issueVmDisks,
  type IssueVmUnits,
} from "../../../src/runner-daemon";
import type { PawsAddresses } from "../../../test/proofs/fixtures/standalone-vms";
import { waitFor } from "../../../test/wait-for";

const command = z.object({
  type: z.enum(["run", "checks", "review"]),
  itemId: z.string(),
  runId: z.string(),
  runnerId: z.string(),
  generation: z.number(),
  repository: z.object({ baseSha: z.string() }),
  profile: z.object({ agent: z.string(), model: z.string().optional() }).optional(),
});

export async function kvmMachine(
  root: string,
  base: string,
  steps: FakeStep[],
  reviewer: string,
  relay?: { node: string; url: string; token: string },
) {
  const dir = join(root, "kvm");
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true, mode: 0o700 });
  const env = { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir };
  const exec = (name: string, ...args: string[]) => execFileSync(name, args, { cwd: dir, env });
  const image = resolve(base);
  assert(!image.includes(",") && existsSync(image));
  const repo = resolve(import.meta.dir, "../../..");
  for (const [entry, file] of [
    [join(import.meta.dir, "kvm-runner.ts"), "runner.js"],
    ["src/acp/testing/fake-agent.ts", "fake-agent.js"],
    ["src/acp/ask-team-mcp.ts", "ask-team-mcp.ts"],
    ["src/process/process-anchor.ts", "process-anchor.ts"],
  ] as const) {
    if (relay && file === "fake-agent.js") continue;
    const built = await Bun.build({ entrypoints: [resolve(repo, entry)], target: "bun" });
    assert(built.success, String(built.logs));
    await Bun.write(join(seed, file), built.outputs[0]!);
  }
  copyFileSync(process.execPath, join(seed, "bun"));
  copyFileSync(join(repo, "package.json"), join(seed, "package.json"));
  if (relay) {
    copyFileSync(relay.node, join(seed, "node"));
    const packages = new Set([
      "@agentclientprotocol/claude-agent-acp",
      "@agentclientprotocol/codex-acp",
      "@anthropic-ai/claude-agent-sdk-linux-x64",
      "@openai/codex-linux-x64",
    ]);
    for (const name of packages) {
      assert(/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) && !name.startsWith("."));
      const manifest = JSON.parse(
        readFileSync(join(repo, "node_modules", name, "package.json"), "utf8"),
      );
      for (const dep of Object.keys(manifest.dependencies ?? {})) packages.add(dep);
    }
    exec(
      "tar",
      "-cf",
      join(seed, "clients.tar"),
      "-C",
      repo,
      ...[...packages, ".bin/claude-agent-acp", ".bin/codex-acp", ".bin/codex"].map(
        (name) => "node_modules/" + name,
      ),
    );
  } else copyFileSync(reviewer, join(seed, "reviewer"));
  writeFileSync(
    join(seed, "network-config"),
    "version: 2\nethernets:\n  proof:\n    match: {name: 'en*'}\n    dhcp4: true\n",
  );
  writeFileSync(
    join(seed, "user-data"),
    [
      "#!/bin/sh",
      "set -eu",
      "exec >/dev/ttyS0 2>&1",
      "mkdir /opt/verification /var/lib/verification",
      "mount -o ro -L cidata /mnt",
      "cd /opt/verification",
      "install -m 755 /mnt/bun bun",
      "install -m 644 /mnt/runner.js /mnt/*.ts /mnt/package.json .",
      ...(relay
        ? [
            "install -m 755 /mnt/node node",
            "tar -xf /mnt/clients.tar",
            "test -x " + guestBubblewrap,
            "if [ -x /usr/sbin/apparmor_parser ]; then",
            "printf '%s\\n' 'abi <abi/4.0>,' 'profile paws-proof-bwrap " +
              guestBubblewrap +
              " flags=(unconfined) { userns, }' | /usr/sbin/apparmor_parser -a",
            "fi",
          ]
        : [
            "install -m 755 /mnt/reviewer reviewer",
            "install -m 644 /mnt/fake-agent.js fake-agent.js",
          ]),
      "install -m 600 -o nobody /mnt/config.json /run/verification.json",
      "umount /mnt",
      "chown nobody /dev/ttyS1 /var/lib/verification",
      "exec runuser -u nobody -- env -i HOME=/var/lib/verification PATH=/opt/verification:/usr/bin:/bin GIT_AUTHOR_NAME=Verification GIT_COMMITTER_NAME=Verification GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_EMAIL=test@example.invalid ./bun --no-env-file runner.js",
    ].join("\n") + "\n",
  );
  const events = join(dir, "events");
  const overlay = join(dir, "disk.qcow2");
  const disk = createFakeIssueVmDiskHelper({ poolBytes: 1024 ** 4, baseBytes: 16 * 1024 ** 3 });
  const disks = issueVmDisks(async (op) => {
    if (op.startsWith("create-") && !existsSync(overlay))
      exec(
        "qemu-img",
        "create",
        "-q",
        "-f",
        "qcow2",
        "-F",
        "raw",
        "-b",
        image,
        overlay,
        op.split("-")[2] + "G",
      );
    if (op.startsWith("delete-")) rmSync(overlay);
    return disk.helper(op);
  });
  let vm: string | undefined;
  let active: string | undefined;
  let startedUnit: string | undefined;
  let bridge: Server | undefined;
  let qemu: Bun.Subprocess | undefined;
  let stopped = false;
  let failure: string | undefined;
  const stop = async () => {
    bridge?.close();
    bridge = undefined;
    if (!qemu || stopped) return;
    active = undefined;
    qemu.kill("SIGTERM");
    await qemu.exited;
    stopped = true;
  };
  const machines = (paws: PawsAddresses) => {
    const units: IssueVmUnits = {
      active: async () => (active ? [active] : []),
      sleepCheck: async () => null,
      async start(unit) {
        try {
          assert(!vm);
          const [, id, , cores, memory] = unit.match(
            /^paws-issue-vm@([A-Z0-9]{26})-(\d+)-(\d+)-(\d+)\.service$/,
          )!;
          vm = id!;
          const staged = join(root, "vm-tokens", vm);
          const token = readFileSync(staged, "utf8").trim();
          assert(/^[A-Za-z0-9_-]{16,256}$/.test(token));
          rmSync(staged);
          writeFileSync(join(seed, "meta-data"), "instance-id: " + vm + "\n");
          writeFileSync(
            join(seed, "config.json"),
            JSON.stringify({
              id: vm,
              paws,
              token,
              steps,
              relayToken: relay?.token,
              relayUrl: relay?.url,
            }),
            {
              mode: 0o600,
            },
          );
          exec(
            "genisoimage",
            "-quiet",
            "-output",
            "seed.iso",
            "-volid",
            "cidata",
            "-joliet",
            "-rock",
            "seed",
          );
          rmSync(join(seed, "config.json"));
          if (relay) {
            rmSync(join(seed, "clients.tar"));
            bridge = await forward(Number(new URL(relay.url).port), () =>
              connect(join(root, "openrouter.sock")),
            );
          }
          const forwards = [
            paws.controlPlaneUrl,
            paws.runnerApiUrl,
            ...(relay ? [relay.url] : []),
          ].map((url) => {
            const { hostname, port } = new URL(url);
            assert(["0.0.0.0", "localhost", "127.0.0.1"].includes(hostname) && Number(port) > 0);
            return "guestfwd=tcp:10.0.2.100:" + port + "-cmd:/usr/bin/nc 127.0.0.1 " + port;
          });
          qemu = Bun.spawn(
            [
              "qemu-system-x86_64",
              "-machine",
              "q35,accel=kvm",
              "-cpu",
              "host",
              "-m",
              memory + "G",
              "-smp",
              cores!,
              "-nodefaults",
              "-no-reboot",
              "-display",
              "none",
              "-serial",
              "file:boot.log",
              "-serial",
              "file:events",
              "-nic",
              "user,model=virtio-net-pci,restrict=on," + forwards.join(","),
              "-drive",
              "if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd",
              "-drive",
              "if=virtio,format=qcow2,file=disk.qcow2",
              "-drive",
              "if=virtio,format=raw,readonly=on,file=seed.iso",
            ],
            { cwd: dir, env, stdin: "ignore", stdout: "ignore", stderr: "inherit" },
          );
          startedUnit = unit;
          active = unit;
          console.log("KVM started", unit, qemu.pid);
          void qemu.exited.then((code) => {
            if (active) failure = "QEMU exited early " + code;
          });
        } catch (error) {
          failure = "KVM startup failed";
          console.error(error);
          throw error;
        }
      },
      stop,
    };
    return { units, disks, stop };
  };
  const read = () => {
    if (failure) throw Error(failure);
    const lines = existsSync(events)
      ? readFileSync(events, "utf8")
          .split("\n")
          .slice(0, -1)
          .filter((s) => s.startsWith("PAWS_F57 "))
          .map((s) => JSON.parse(s.slice(9)))
      : [];
    const failed = lines.find((e) => e.failure);
    if (failed) throw Error("Guest failure " + failed.failure);
    return lines;
  };
  async function finish(store: Db, itemId: string, head: string) {
    const lines = read();
    assert(vm && startedUnit);
    const { boot, id } = z.object({ boot: z.string().uuid(), id: z.literal(vm) }).parse(lines[0]);
    const runnerId = z.string().parse(lines[1]?.runnerId);
    const commands = lines.filter((e) => e.type).map((e) => command.parse(e));
    assert.deepEqual(
      commands.map((c) => c.type),
      ["run", "checks", "review"],
    );
    const run = commands[0]!;
    assert(
      commands.every(
        (c) => c.runnerId === runnerId && c.itemId === itemId && c.runId === run.runId,
      ),
    );
    assert.equal(run.repository.baseSha, head);
    assert.notEqual(boot, readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
    assert(
      lines.some((e) => e.readFix === true),
      "Guest reviewer must read the corrected source",
    );
    const row = () => store.run((q) => issueVmByIdSteps(q, id));
    const asleep = await waitFor(
      async () => {
        const current = await row();
        if (current?.state === "asleep") return current;
        await new Promise((r) => setTimeout(r, 500));
      },
      { timeoutMs: 120000, what: "guest sleep", observe: async () => (await row())?.state },
    );
    assert(
      asleep && asleep.runnerId === runnerId && asleep.itemId === itemId && asleep.hostRunnerId,
    );
    const afterRetention = asleep.stateAt + 60 * 60 * 1000 + 1;
    const sweep = createIssueVmSweep(store, {
      drivers: { host: createHostIssueVmDriver({ store }) },
      now: () => afterRetention,
    });
    try {
      await sweep();
    } finally {
      await sweep.stop();
    }
    const deleted = await row();
    assert.equal(deleted?.state, "deleted");
    const standing = await store.run((q) => runnerStandingSteps(q, runnerId));
    assert(standing?.revokedAt);
    assert.equal((await disks.list()).length, 0);
    assert(stopped && !existsSync(overlay) && !active);
    const workspaceId = asleep.workspaceId;
    const intervals = await store.run((q) =>
      issueVmAwakeIntervalsSteps(q, { workspaceId, from: 0, to: Date.now() + 1 }),
    );
    const spend = await store.run((q) => issueVmSpendSteps(q, { workspaceId, at: Date.now() }));
    assert.equal(spend.spentUsd, 0);
    assert(
      intervals.length === 1 &&
        intervals[0]?.provider === "host" &&
        intervals[0].endedAt &&
        intervals[0].endedAt >= intervals[0].startedAt,
    );
    return {
      id,
      unit: startedUnit,
      boot,
      runnerId,
      hostRunnerId: asleep.hostRunnerId,
      generation: deleted.generation,
      commands,
      stopped,
      diskRemoved: true,
      runnerRevoked: true,
      spentUsd: spend.spentUsd,
      intervals,
    };
  }
  return { machines, read, finish };
}
