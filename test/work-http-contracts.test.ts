import { expect, test } from "bun:test";
import { send } from "../src/http-contract";
import { workContracts as routes } from "../src/work-start";

const work = { itemId: "item", key: "PAWS-1" };
const proposal = {
  ...work,
  version: 1,
  title: "Copy",
  brief: "Improve the copy",
  acceptanceCriteria: "Readable",
  repository: "acme/docs",
  proposedPriority: "high",
  proposedBy: "ada",
  proposedAt: 1,
  proposedByName: "Ada",
};

test("New work retains local setup information and folders", async () => {
  const body = {
    canStart: true,
    reason: null,
    repositories: [],
    local: {
      refusal: null,
      missing: ["agent", "machine"],
      empty: true,
      folders: [{ id: "folder", name: "Project", branch: "main" }],
    },
  };
  expect(await send(routes.form, 200, body).json()).toEqual(body);
});
test("starting work retains its session key and creation state", async () => {
  const body = { ...work, created: true };
  expect(await send(routes.start, 201, body).json()).toEqual(body);
});
test("visible proposals retain the author and priority", async () => {
  const body = { proposals: [proposal] };
  expect(await send(routes.proposals, 200, body).json()).toEqual(body);
});
test("saving or revising a proposal retains the full proposal", async () => {
  for (const status of [200, 201])
    expect(await send(routes.propose, status, proposal).json()).toEqual(proposal);
});
test("relationship changes retain readiness, blockers and refusal reasons", async () => {
  const body = {
    ok: true,
    key: "PAWS-1",
    version: 1,
    dependsOn: ["PAWS-2"],
    parentKey: "PAWS-3",
    readiness: "blocked",
    blocking: ["PAWS-2"],
  };
  expect(await send(routes.relations, 200, body).json()).toEqual(body);
  const refusal = { error: "These blockers would make a cycle.", reason: "dependency_cycle" };
  expect(await send(routes.relations, 409, refusal).json()).toEqual(refusal);
});

const detail = {
  title: "Review",
  brief: "Review changes",
  acceptanceCriteria: "Approved",
  repository: "acme/docs",
};
const template = { ...detail, id: "template", name: "Weekly review" };
const schedule = {
  ...detail,
  id: "schedule",
  workspaceId: "workspace",
  userId: "ada",
  sourceItemId: "item",
  itemId: "item",
  frequency: "weekly",
  localTime: "09:00",
  timeZone: "UTC",
  weekday: 1,
  state: "paused",
  nextOccurrence: 5,
  failureReason: "Missing repository",
};

for (const [contract, status, body] of [
  [routes.templates, 200, { templates: [template] }],
  [routes.createTemplate, 201, template],
  [routes.updateTemplate, 200, template],
  [routes.removeTemplate, 200, { ok: true }],
  [routes.schedules, 200, { schedules: [schedule] }],
  [routes.createSchedule, 201, schedule],
  [routes.updateSchedule, 200, schedule],
  [routes.archive, 200, { itemId: "item", archived: true, version: 3 }],
  [routes.archive, 409, { error: "Changed", stale: true }],
] as const)
  test(`${contract.method} ${contract.path} preserves the ${status} body`, async () => {
    expect(await send(contract, status, body).json()).toEqual(body);
  });

test("templates keep the criteria alias and prefer explicit acceptance criteria", () => {
  const input = { name: " Review ", title: " Topic ", brief: " Work ", criteria: " Done " };
  expect(routes.createTemplate.request.parse(input)).toEqual({
    name: "Review",
    title: "Topic",
    brief: "Work",
    acceptanceCriteria: "Done",
    repository: null,
  });
  expect(routes.updateTemplate.request.parse({ ...template, criteria: 10 })).toEqual({
    ...detail,
    name: template.name,
  });
});
