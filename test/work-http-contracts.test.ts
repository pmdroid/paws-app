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
