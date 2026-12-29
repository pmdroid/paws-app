import { expect, test } from "bun:test";
import { send } from "../src/http-contract";
import { issueVmContracts } from "../src/issue-vm";
import { vmLimitContracts } from "../src/settings";

const routes = { ...issueVmContracts, ...vmLimitContracts };
const limits = { perMember: 1, workspaceMax: 4, deleteAfterHours: 1 };
const grant = {
  id: "g",
  memberUserId: "m",
  limit: 2,
  endsAt: 100,
  grantedBy: "owner",
  createdAt: 1,
  revokedAt: null,
};
const inUse = { creating: 1, awake: 0, asleep: 0, total: 1 };
const size = { vcpus: 1, memoryGb: 2, diskGb: 10 };
const ownSpend = { month: "2026-06", spentUsd: 1, monthlyLimitUsd: 4 };
const spend = {
  ...ownSpend,
  memberMonthlyLimitUsd: 2,
  prices: { cloud: 0.05 },
  catalog: {
    checkedAt: null,
    labels: { cloud: "Cloud" },
    limits: { cloud: [size] },
    sizes: { cloud: [{ ...size, hourlyUsd: 0.05, stoppedHourlyUsd: 0 }] },
  },
};
const order = ["cloud"];
const samples = {
  limits,
  saveLimits: limits,
  list: {
    allowance: { inUse: 1, limit: 2, grantEndsAt: 100 },
    vms: [
      {
        id: "vm",
        state: "creating",
        stateSince: 1,
        createdAt: 1,
        identifier: "X-1",
        title: "task",
        provider: "cloud",
        providerLabel: "Cloud",
        installed: false,
        providerVmId: "vm1",
        own: true,
        memberName: "name",
        hostRunnerName: null,
        runnerId: null,
        runnerName: null,
        failure: null,
        operation: "create",
        phase: "creating",
        detail: "Allocating",
        spec: {
          ...size,
          packages: [],
          probeAgent: "a",
          probeProfiles: [{ agent: "a", model: "m", effort: "high" }],
        },
      },
    ],
  },
  create: { grant },
  revoke: { grant: { ...grant, revokedAt: 2 } },
  members: {
    members: [{ userId: "m", name: "name", role: "member", inUse, limit: 2, grant }],
    failingDeletes: [
      {
        id: "vm",
        itemId: "i",
        memberUserId: "m",
        provider: "cloud",
        failure: "busy",
        since: 2,
        retryAt: 4,
      },
    ],
  },
  order,
  saveOrder: order,
  ownSpend,
  spend,
  saveSpend: spend,
};
for (const key of Object.keys(routes) as (keyof typeof routes)[]) {
  const route = routes[key];
  test(route.method + " " + route.path, async () => {
    const body = samples[key];
    expect(await send(route, key === "create" ? 201 : 200, body).json()).toEqual(body);
  });
}
test("own spend cannot include workspace prices or member rows", async () => {
  expect(
    await send(routes.ownSpend, 200, { ...spend, members: samples.members.members }).json(),
  ).toEqual(ownSpend);
});
