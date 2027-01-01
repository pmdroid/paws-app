import { statusApi, type Screen } from "./screen";

const path = "/settings/vm-costs";
const now = "2026-12-21T22:15:00.000Z";
const minutesAgo = (minutes: number) => Date.parse(now) - minutes * 60_000;
const ready = "[data-vm-allowance]";

const vm = { memberName: "Omar Haddad", hostRunnerName: null, runnerId: null, failure: null };
const own = {
  ...vm,
  own: true,
  provider: "boat",
  providerLabel: "Boat",
  state: "awake",
  phase: "ready",
  identifier: "ACME-2476",
  title: "Add a search field to settings",
  spec: { vcpus: 2, memoryGb: 4 },
  stateSince: minutesAgo(40),
};
const someoneElses = {
  ...own,
  own: false,
  memberName: "Aisha Khan",
  identifier: "ACME-3015",
  title: "Wire the OAuth client ID into the desktop sign-in",
};
const allowance = { inUse: 1, limit: 2, grantEndsAt: null };

const api = (spentUsd: number | null, vms: object = { allowance, vms: [own, someoneElses] }) => ({
  ...statusApi(),
  "/api/auth/session": {
    role: "member",
    signIn: "github",
    workspaceId: "workspace",
    userId: "omar",
    csrfToken: "",
    user: { name: "Omar Haddad", email: "omar@example.com" },
    workspaces: [{ id: "workspace", name: "Acme", role: "member" }],
    setup: { repositories: 2, complete: true },
  },
  "/api/runners/issue-vms?own=1": vms,
  "/api/settings/issue-vm/own-spend": { month: "2026-12", spentUsd, monthlyLimitUsd: 50 },
});

export default [
  { name: "settings-vm-costs", path, now, ready, api: api(12.4), widths: [1440, 1024, 390] },
  { name: "settings-vm-costs-reached", path, now, ready, api: api(50) },
  {
    name: "settings-vm-costs-granted",
    path,
    now,
    ready,
    api: api(12.4, {
      allowance: { inUse: 2, limit: 4, grantEndsAt: Date.parse("2027-01-04T09:00:00.000Z") },
      vms: [
        own,
        {
          ...own,
          state: "asleep",
          phase: "asleep",
          identifier: "ACME-2502",
          title: "Sort the invoices by date",
        },
      ],
    }),
  },
  {
    name: "settings-vm-costs-no-vm",
    path,
    now,
    ready,
    api: api(null, { allowance: { inUse: 0, limit: 0, grantEndsAt: null }, vms: [] }),
  },
] satisfies Screen[];
