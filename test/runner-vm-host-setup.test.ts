import { expect, test } from "bun:test";
import { issueVmHostRole, VM_HOST_MARKER } from "../src/runner-cli/daemon";

test("vm-host init, update and status set up a VM host against a fake root with stubbed tools", async () => {
  const child = Bun.spawn(
    [
      "python3",
      "-I",
      "-B",
      new URL("local/linux-release-test.py", import.meta.url).pathname,
      new URL("../deploy/linux/release.py", import.meta.url).pathname,
      "VmHostSetup",
    ],
    { env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stdout + stderr).not.toContain("skipped");
  expect(stderr).toMatch(/Ran 11 tests[\s\S]*\nOK\n?$/);
  expect(code).toBe(0);
});

test("the daemon is a VM host only where the marker exists, whatever unit files the package left", () => {
  const units = [
    "/usr/lib/systemd/system/paws-issue-vm@.service",
    "/usr/lib/systemd/system/paws-issue-vm-disk@.service",
    "/etc/systemd/system/paws-issue-vm@.service",
    "/etc/systemd/system/paws-issue-vm-disk@.service",
  ];
  const on = (...paths: string[]) => issueVmHostRole((path) => paths.includes(path));
  expect(on(...units)).toEqual({ vmHost: false, disks: false });
  expect(on("/etc/paws-runner/issue-vm", ...units)).toEqual({ vmHost: false, disks: false });
  expect(on(VM_HOST_MARKER)).toEqual({ vmHost: true, disks: false });
  expect(on(VM_HOST_MARKER, ...units)).toEqual({ vmHost: true, disks: true });
  expect(VM_HOST_MARKER).toBe("/etc/paws-runner/vm-host");
});
