import { expect, test } from "bun:test";
import { send } from "../src/http-contract";
import { workflowContracts as routes } from "../src/settings";

const ci = { ciFixAttempts: 1, source: { source: "environment", variable: "LIMIT" } };
const brief = { template: null, defaultTemplate: "text", placeholders: ["title"] };
const source = { kind: "git", url: "a/b", ref: "main", subfolder: "a" };
const dates = { createdAt: 1, updatedAt: 2, removedAt: null };
const pin = { name: "a", version: "1", sha256: "0", sizeBytes: 3, agents: ["a"] };
const skills = {
  skills: [{ ...dates, ...pin, source }],
  rollouts: [],
  updates: { a: "2" },
  limitBytes: 10,
  notice: "Saved",
  projectRoots: { projects: {} },
};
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
const hooks = { hooks: [], events: [], skills: [], limit: 1, limitBytes: 10 };
const uploaded = { skill: "formatter", path: "hooks/fmt.sh", command: "fmt.sh" };
const foundHook = {
  id: "hook",
  source: "hooks.json",
  event: "after_edit",
  label: "Format",
  matcher: null,
  command: "fmt",
  timeoutSeconds: 10,
  reason: null,
};
const found = [
  { path: "fmt", name: "format", description: "Format changes", added: false, hooks: [foundHook] },
];
const samples = {
  brief,
  saveBrief: brief,
  preview: { identifier: "A-1", text: "ok", total: 2, sections: [] },
  hooks,
  changeHooks: { ...hooks, notice: "Uploaded", uploaded },
  changeSkills: { ...skills, found },
  groupFindings: findings,
  skills,
  saveSkills: skills,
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
