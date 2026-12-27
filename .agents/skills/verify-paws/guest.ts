import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

export function verifyGuest(directory: string, base: string) {
  const browser = join(directory, "browser");
  const receipt = z
    .object({
      accepted: z.string().regex(/^[0-9a-f]{40}$/),
      branch: z.literal("addition"),
      clients: z.literal("scripted"),
    })
    .parse(JSON.parse(readFileSync(join(browser, "accepted.json"), "utf8")));
  const image = resolve(base);
  assert(!image.includes(","));
  const bundle = readFileSync(join(browser, "addition.bundle")).toString("base64");
  const root = mkdtempSync(join(tmpdir(), "paws-guest-"));
  const env = { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root };
  const marker = "PAWS_GUEST_PASS " + receipt.accepted;
  try {
    writeFileSync(join(root, "network-config"), "version: 2\nethernets: {}\n");
    writeFileSync(join(root, "meta-data"), "instance-id: paws-" + receipt.accepted + "\n");
    writeFileSync(
      join(root, "user-data"),
      [
        "#!/bin/sh",
        "set -eu",
        "exec >/dev/ttyS0 2>&1",
        "trap 'poweroff' EXIT",
        "cd /tmp",
        "echo " + bundle + " | base64 -d > work.bundle",
        "git clone -q --branch addition work.bundle work",
        "cd work",
        'test "$(git rev-parse HEAD)" = ' + receipt.accepted,
        "python3 -B check.py",
        "echo " + marker,
      ].join("\n") + "\n",
    );
    execFileSync(
      "genisoimage",
      [
        "-quiet",
        "-output",
        "seed.iso",
        "-volid",
        "cidata",
        "-joliet",
        "-rock",
        "user-data",
        "meta-data",
        "network-config",
      ],
      { cwd: root, env },
    );
    execFileSync(
      "timeout",
      [
        "-k",
        "5s",
        "300s",
        "qemu-system-x86_64",
        "-machine",
        "q35,accel=kvm",
        "-cpu",
        "host",
        "-m",
        "2048",
        "-smp",
        "2",
        "-nodefaults",
        "-no-reboot",
        "-nic",
        "none",
        "-display",
        "none",
        "-serial",
        "file:serial.log",
        "-drive",
        "if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd",
        "-drive",
        "if=virtio,format=raw,snapshot=on,file=" + image,
        "-drive",
        "if=virtio,format=raw,readonly=on,file=seed.iso",
      ],
      { cwd: root, env, stdio: "inherit" },
    );
    assert(
      readFileSync(join(root, "serial.log"), "utf8")
        .split(/[\r\n]+/)
        .includes(marker),
      "Missing guest checkout receipt",
    );
    writeFileSync(
      join(directory, "guest.json"),
      JSON.stringify({
        accepted: receipt.accepted,
        accelerator: "kvm",
        check: "python3 -B check.py",
        network: false,
      }) + "\n",
      { flag: "wx" },
    );
    console.log(marker);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
