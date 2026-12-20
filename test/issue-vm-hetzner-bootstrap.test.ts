import { expect, test } from "bun:test";
import { hetznerIssueVmStartupData, type HetznerIssueVmBootstrap } from "../src/issue-vm";

const id = "01HZ0000000000000000000000";
const fake = "1234567890123456789012345678901234567890123";
const now = 1_800_000_000_000;

function fixture(): HetznerIssueVmBootstrap {
  return {
    issueVmId: id,
    generation: 2,
    now,
    enrollment: {
      purpose: "issue-vm",
      issueVmId: id,
      generation: 2,
      token: fake,
      expiresAt: now + 300_000,
    },
    runnerVersion: "0.1.133",
    controlPlaneUrl: "https://paws.example.com",
    runnerApiUrl: "https://runner.example.com:9443",
  };
}

test("only generates a parseable, bounded first-boot script using the pinned, prebuilt runner", () => {
  const source = hetznerIssueVmStartupData(fixture());
  const check = Bun.spawnSync(["sh", "-n"], { stdin: Buffer.from(source) });
  expect(check.exitCode).toBe(0);
  expect(source.startsWith("#!/bin/sh\nset +x\nset -eu")).toBe(true);
  expect(Buffer.byteLength(source)).toBeLessThan(32 * 1024);
  expect(source).toContain("'installed 0.1.133'");
  expect(source).toContain("runner enroll --config /etc/paws-runner/config.json");
  expect(source).toContain("--name paws-vm-01hz0000000000000000000000");
  expect(source).toContain('"controlPlaneUrl":"https://paws.example.com"');
  expect(source).toContain('"runnerApiUrl":"https://runner.example.com:9443"');
  expect(source).not.toMatch(/curl|apt-get|tailscale|chmod 777|set -x|--insecure/);
});

test("checks volatile account homes and disables persistent secret use before enrollment", () => {
  const source = hetznerIssueVmStartupData(fixture());
  const enroll = source.indexOf("runner enroll");
  expect(enroll).toBeGreaterThan(0);
  const preflight = source.slice(0, enroll);
  for (const gate of [
    "The Hetzner image does not have the issue VM marker.",
    "The runner credential store is not isolated in /run.",
    "paws-agent rootless Docker daemon",
    "findmnt -rn --mountpoint /run --types tmpfs",
    "findmnt -nr -o OPTIONS --mountpoint",
    "nosuid nodev noexec",
    "RequiresMountsFor=/var/lib/paws-agent/.paws-accounts",
    "ExecStartPre=/usr/local/libexec/paws-check-issue-account-mount",
  ]) {
    expect(preflight).toContain(gate);
  }
  expect(source.indexOf("systemctl enable --now")).toBeGreaterThan(enroll);
  expect(source.indexOf('rm -f -- "$work/token"')).toBeLessThan(
    source.indexOf("systemctl enable --now"),
  );
  expect(source.match(new RegExp(fake, "g"))).toHaveLength(1);
  expect(source).toContain(`<<'PAWS_HETZNER_TOKEN'\n${fake}\nPAWS_HETZNER_TOKEN`);
  expect(source).toContain('--token-file "$work/token" >/dev/null 2>&1');
  expect(source).toContain("trap 'rm -rf -- \"$work\"' EXIT");
});

test.each([
  "http://paws.example.com",
  "https://user:password@paws.example.com",
  "https://paws.example.com?authorization=fixture",
  "https://paws.example.com#location",
  "https://paws.example.com/v1/path",
  "https://host.tailnet.ts.net",
  "https://paws.internal",
  "https://localhost",
  "https://127.0.0.1",
  "https://10.0.0.5",
  "https://[::1]",
])("doesn't emit first-boot data for an unsafe origin %s", (runnerApiUrl) => {
  expect(() => hetznerIssueVmStartupData({ ...fixture(), runnerApiUrl })).toThrow(
    "public HTTPS origins",
  );
});

test("rejects another create claim's token, an expired token, or a long-lived token", () => {
  const config = fixture();
  for (const enrollment of [
    { ...config.enrollment, issueVmId: "01HZ0000000000000000000001" },
    { ...config.enrollment, generation: 1 },
    { ...config.enrollment, expiresAt: now },
    { ...config.enrollment, expiresAt: now + 600_001 },
    { ...config.enrollment, token: `${fake}\nPAWS_HETZNER_TOKEN\nunsafe` },
  ]) {
    expect(() => hetznerIssueVmStartupData({ ...config, enrollment })).toThrow(
      "short-lived enrollment for this issue VM create claim",
    );
  }
});

test("rejects unpinned and shell-like runner versions", () => {
  for (const runnerVersion of ["latest", "v0.1.133", "0.1.133'; exit 1"]) {
    expect(() => hetznerIssueVmStartupData({ ...fixture(), runnerVersion })).toThrow(
      "exact pinned release",
    );
  }
});
