import { localSession, statusApi, type Screen } from "./screen";

const api = (local: boolean) => ({
  ...statusApi(),
  "/api/setup": {
    role: "admin",
    local,
    codeHost: !local,
    issueVms: true,
    issueVmAllowance: true,
    vmProviders: ["host"],
    agent: true,
    delegated: true,
  },
  "/api/runners/agent-accounts": {
    canManage: true,
    accounts: ["claude", "codex"].map((agent, index) => ({
      agent,
      id: "account-" + index,
      extraUsage: false,
      signingIn: false,
      credential: { refreshedAt: Date.parse("2026-10-07T20:15:00.000Z"), runner: null },
      usage: null,
    })),
  },
  "/api/settings/plugins": { entries: [] },
  "/api/mcp-connections": { connections: [] },
  "/api/runners/issue-vms": { vms: [], allowance: { inUse: 1, limit: 2, grantEndsAt: null } },
  "/api/settings/issue-vm/own-spend": { month: "2026-10", spentUsd: 1.73, monthlyLimitUsd: 150 },
});
export default [
  {
    name: "settings-account",
    path: "/settings/account",
    api: api(false),
    ready: ".account-summary .ok",
    widths: [1440, 1024, 390],
  },
  {
    name: "settings-account-local",
    path: "/settings/account",
    ready: ".account-summary .ok",
    api: { ...api(true), "/api/auth/session": localSession },
  },
] satisfies Screen[];
