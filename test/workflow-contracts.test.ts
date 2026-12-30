import { expect, test } from "bun:test";
import { send } from "../src/http-contract";
import { workflowContracts as routes } from "../src/settings";

const ci = { ciFixAttempts: 1, source: { source: "environment", variable: "LIMIT" } };
const brief = { template: null, defaultTemplate: "text", placeholders: ["title"] };
const files = { repository: "a/b", path: "a", conflicts: 2, items: ["a"], held: true };
const merging = {
  ...ci,
  default: { order: "queue", mainMoved: "green" },
  autoApproveHighRisk: false,
  overlapHold: true,
  parallel: 1,
  conflictProneAfter: 2,
  conflictProneDays: 3,
  riskGate: { on: false, reason: "off" },
  upToDateRule: ["a/b"],
  hotFiles: [{ ...files, holds: [{ held: "a", holder: "b" }] }],
};
const queue = {
  merge: ci,
  queue: { startTimeoutHours: 6, maxRunningPerOwner: 1 },
  revision: "rev",
};
const findings = { grouping: true, groupingTime: "06:00" };
const experimental = { prLabelTool: true, pullRequestArtifacts: true, notebookFlush: true };
const hooks = { hooks: [], events: [], limit: 1 };
const samples = {
  brief,
  saveBrief: brief,
  preview: { identifier: "A-1", text: "ok", total: 2, sections: [] },
  hooks,
  changeHooks: { ...hooks, notice: "Added the hook." },
  groupFindings: findings,
  merging,
  saveMerging: merging,
  queue,
  saveQueue: queue,
  findings,
  saveFindings: findings,
  experimental,
  saveExperimental: experimental,
};
for (const name of Object.keys(routes) as (keyof typeof routes)[]) {
  const route = routes[name];
  test(route.method + " " + route.path, async () => {
    const body = samples[name];
    expect(await send(route, 200, body).json()).toEqual(body);
  });
}
