import { expect, test } from "bun:test";
import {
  runnerDetailMarkup,
  vmHostRailMarkup,
  vmHostRowMarkup,
  type Runner,
  type VmHost,
} from "./runners";

const NOW = 1_800_000_000_000;
const host: VmHost = {
  id: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
  name: "agentbox",
  status: "active",
  online: true,
  slots: { used: 0, total: 2 },
  vm: { vcpus: 2, memoryGb: 4, diskGb: 30 },
  addedBy: "Admin",
};
const runner: Runner = {
  id: host.id,
  ownerUserId: "admin",
  name: host.name,
  status: "active",
  metrics: null,
  os: { id: "ubuntu", version: "26.04" },
  version: null,
  idle: true,
  codingAgents: [
    {
      agent: "claude",
      name: "Claude",
      version: "1.0.0",
      status: "current",
      error: null,
      reportedAt: NOW,
    },
  ],
};
const view = { now: NOW, serverVersion: null };
const page = { ...view, userId: "admin", role: "admin", busy: false };

test("a VM host row names no agents and asks for no sign-in", () => {
  const row = vmHostRowMarkup(host, view, runner);
  expect(row).toContain("VM host");
  expect(row).not.toContain("sign-in");
  expect(row).not.toContain("Claude");
});

test("a VM host's rail has no Software tab and names no agents", () => {
  const rail = vmHostRailMarkup(
    host,
    { ...view, manages: true, pauses: true, busy: false },
    runner,
  );
  expect(rail).toContain('data-machine-panel="Resources"');
  expect(rail).not.toContain('data-machine-panel="Software"');
  expect(rail).not.toContain("Agents");
  expect(rail).not.toContain("Claude");
});

test("a VM host's own page has no Agents block", () => {
  const markup = runnerDetailMarkup(runner, { ...page, host });
  expect(markup).not.toContain(`runner-${host.id}-agents`);
  expect(markup).not.toContain("data-coding-agent");
});

test("an issue VM's page lists its installed agents with no sign-in state", () => {
  const markup = runnerDetailMarkup({ ...runner, isolation: "issue_vm" }, page);
  expect(markup).toContain(`runner-${host.id}-agents`);
  expect(markup).toContain('data-coding-agent="claude"');
  expect(markup).toContain("Installed");
  expect(markup).not.toContain("sign-in");
});

test("a paused VM host that has never run work asks for no agent accounts before it is turned on", () => {
  const markup = runnerDetailMarkup(
    { ...runner, status: "paused", hasRunWork: false },
    { ...page, host: { ...host, status: "paused" } },
  );
  expect(markup).toContain("Turn on");
  expect(markup).not.toContain("agent accounts");
  expect(markup).not.toContain("data-runner-accounts");
});
