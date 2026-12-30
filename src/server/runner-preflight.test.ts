import { expect, test } from "bun:test";
import { inspectRunnerHost } from "./runner-preflight";

function fixture(extra: Record<string, string> = {}) {
  const files: Record<string, string> = {
    "/etc/os-release": 'ID=ubuntu\nVERSION_ID="24.04"',
    "/proc/sys/net/ipv4/ip_forward": "1",
    ...extra,
  };
  return {
    platform: "linux" as const,
    arch: "x64" as const,
    version: "1.2.3",
    exists: (path: string) => path.startsWith("/usr/") || path in files,
    kvm: () => true,
    disk: () => 60,
    read: (path: string) => {
      if (!(path in files)) throw new Error("Unexpected path: " + path);
      return files[path]!;
    },
  };
}

test("host preparation requires supported KVM, disk space, a published release and networking", () => {
  const ready = fixture();
  expect(inspectRunnerHost(ready)).toMatchObject({ version: "1.2.3", problem: null });
  for (const change of [
    { kvm: () => false },
    { disk: () => 45 },
    { version: "development" },
    { exists: () => false },
    fixture({ "/proc/sys/net/ipv4/ip_forward": "0" }),
    fixture({ "/etc/os-release": "ID=other" }),
  ]) {
    const blocked = inspectRunnerHost({ ...ready, ...change });
    expect(blocked.version).toBeNull();
    expect(blocked.problem).toBeTruthy();
  }
});

test("stale images, interrupted installs, an issue VM and existing configurations never enroll again", () => {
  for (const path of [
    "/etc/paws-runner",
    "/etc/paws-runner/config.json",
    "/etc/paws-runner/vm-host",
    "/etc/paws-runner/issue-vm",
    "/opt/paws-runner/VERSION",
  ]) {
    expect(inspectRunnerHost(fixture({ [path]: "0.0.1" })).version).toBeNull();
  }
  const metadata = "/var/lib/paws-issue-vm/host/base.json";
  const image = "paws-issue-vm-20261017-runner-1.2.3-amd64.raw";
  for (const runner of ["1.2.3", "0.1.2"]) {
    const result = inspectRunnerHost(
      fixture({
        [metadata]: JSON.stringify({ image, runner }),
        ["/var/lib/paws-issue-vm/" + image]: "",
      }),
    );
    expect(result.version).toBeNull();
    expect(result.checks.find((c) => c.label === "Base disk")?.detail).toBe(
      runner === "1.2.3" ? "Matches this release" : "Missing or incompatible",
    );
  }
});
