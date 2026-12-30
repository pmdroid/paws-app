import { existsSync, readFileSync, statfsSync, statSync } from "node:fs";
import { buildVersion } from "../assets";
import { journalCaught } from "../journal";

/* Invariant: No privileged subprocess, config contents or user-supplied paths in a dashboard check. */
const root = "/var/lib/paws-issue-vm";
const tools = [
  "/usr/bin/curl",
  "/usr/bin/qemu-img",
  "/usr/sbin/mkfs.vfat",
  "/usr/bin/mcopy",
  "/usr/sbin/losetup",
  "/usr/sbin/nft",
  "/usr/sbin/ip",
];
const host = {
  platform: process.platform,
  arch: process.arch,
  version: buildVersion,
  exists: existsSync as (path: string) => boolean,
  read: (path: string) => readFileSync(path, "utf8").trim(),
  kvm: () => statSync("/dev/kvm", { throwIfNoEntry: false })?.isCharacterDevice() ?? false,
  disk: () => {
    const { bavail, bsize } = statfsSync("/var/lib");
    return Math.floor((bavail * bsize) / 2 ** 30);
  },
};

export function inspectRunnerHost(machine: typeof host = host) {
  const checks: { label: string; detail: string }[] = [];
  const blocked = (problem: string) => ({ version: null, checks, problem });
  try {
    if (machine.platform !== "linux" || !["arm64", "x64"].includes(machine.arch))
      return blocked("Choose an existing VM host, a cloud provider or a supported Linux server.");
    const os = machine.read("/etc/os-release");
    if (!/^ID="?ubuntu"?$/m.test(os) || !/^VERSION_ID="?24\.04"?$/m.test(os))
      return blocked(
        "Automatic preparation requires Ubuntu 24.04. You can add another machine from Runners.",
      );
    const version =
      machine.version && /^\d+\.\d+\.\d+$/.test(machine.version) ? machine.version : null;
    const kvm = machine.kvm();
    const free = machine.disk();
    const missing = tools
      .filter((path) => !machine.exists(path))
      .map((path) => path.split("/").pop());
    const forward = machine.read("/proc/sys/net/ipv4/ip_forward") === "1";
    const installed = machine.exists("/opt/paws-runner/VERSION");
    const matched = installed && machine.read("/opt/paws-runner/VERSION") === version;
    const configured = machine.exists("/etc/paws-runner/config.json");
    const marker = machine.exists("/etc/paws-runner/vm-host");
    let image = "Build required";
    if (machine.exists(root + "/host/base.json")) {
      const record = JSON.parse(machine.read(root + "/host/base.json")) as {
        image?: unknown;
        runner?: unknown;
      };
      const arch = machine.arch === "arm64" ? "arm64" : "amd64";
      image =
        typeof record.image === "string" &&
        /^paws-issue-vm-\d+-runner-\d+\.\d+\.\d+-(amd64|arm64)\.raw$/.test(record.image) &&
        record.runner === version &&
        record.image.endsWith("-runner-" + version + "-" + arch + ".raw") &&
        machine.exists(root + "/" + record.image)
          ? "Matches this release"
          : "Missing or incompatible";
    }
    checks.push(
      {
        label: "Virtualization",
        detail: kvm ? "/dev/kvm available" : "Enable KVM and check again",
      },
      { label: "Free disk", detail: free + " GiB available · 46 GiB minimum" },
      {
        label: "System tools",
        detail: missing.length ? "Missing " + missing.join(", ") : "Installed",
      },
      {
        label: "VM networking",
        detail: forward
          ? "IPv4 forwarding on · verify firewall and guest access manually"
          : "Enable IPv4 forwarding and configure the VM firewall",
      },
      {
        label: "Runner",
        detail: installed
          ? matched
            ? "Version matches"
            : "Version mismatch"
          : version
            ? "Install " + version
            : "No matching package",
      },
      { label: "Base disk", detail: image },
      {
        label: "Enrollment",
        detail: configured ? "Configuration exists · check Runners" : "No configuration detected",
      },
    );
    if (machine.exists("/etc/paws-runner/issue-vm"))
      return blocked("An issue VM cannot be a VM host.");
    if (
      installed ||
      configured ||
      marker ||
      image !== "Build required" ||
      machine.exists("/etc/paws-runner")
    )
      return blocked(
        "Existing or interrupted setup detected. Check Runners and resume the existing installation before issuing another command.",
      );
    if (!kvm) return blocked("KVM is unavailable on this host.");
    if (free < 46) return blocked("Free disk space for the base image and one VM.");
    if (missing.length || !forward)
      return blocked("Complete the system tools and VM network setup first.");
    if (!version)
      return blocked("Install a published Paws release to match runner and image versions.");
    return { version, checks, problem: null };
  } catch (error) {
    journalCaught(error, "runnerPreflight.inspect", null);
    return blocked("Host checks unavailable. Verify this machine manually or choose another host.");
  }
}
