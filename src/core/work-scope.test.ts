import { expect, test } from "bun:test";
import {
  blockerLabelHold,
  hasWorkItemLabel,
  MAX_WORK_ITEM_LABELS,
  workItemLabels,
  workItemProject,
  workItemScopeProblem,
} from "./work-scope";

test("a project is trimmed, and one without an id is none", () => {
  expect(workItemProject({ id: " billing ", name: " Billing " })).toEqual({
    id: "billing",
    name: "Billing",
  });
  expect(workItemProject({ id: "billing", name: " " })).toEqual({ id: "billing", name: null });
  expect(workItemProject({ id: " ", name: "Billing" })).toBeNull();
  expect(workItemProject(null)).toBeNull();
});

test("labels are trimmed, blanks dropped and repeats in another case dropped", () => {
  expect(workItemLabels([" Backend ", "", "backend", "needs deploy", 3, "Web"])).toEqual([
    "Backend",
    "needs deploy",
    "Web",
  ]);
  expect(workItemLabels(undefined)).toEqual([]);
  expect(hasWorkItemLabel(["Needs Deploy"], " needs deploy")).toBe(true);
  expect(hasWorkItemLabel(["needs deployment"], "needs deploy")).toBe(false);
});

test("a blocker's labels decide what the blocked item waits for after the merge", () => {
  expect(blockerLabelHold(["Needs Runner Release"])).toBe("runner_release");
  expect(blockerLabelHold(["needs deploy"])).toBe("deploy");
  expect(blockerLabelHold(["needs deploy", "needs runner release"])).toBe("runner_release");
  expect(blockerLabelHold(["Backend"])).toBeNull();
});

test("a project and labels that a person typed are checked before they are kept", () => {
  expect(workItemScopeProblem({ project: { id: "billing" }, labels: ["web"] })).toBeNull();
  expect(workItemScopeProblem({})).toBeNull();
  expect(workItemScopeProblem({ project: { name: "Billing" } })).toBe(
    "A project name needs a project id",
  );
  expect(workItemScopeProblem({ project: { id: "x".repeat(201) } })).toContain("project id");
  expect(workItemScopeProblem({ labels: [1] })).toBe("Labels must be text");
  expect(workItemScopeProblem({ labels: ["x".repeat(201)] })).toContain("A label");
  expect(
    workItemScopeProblem({
      labels: Array.from({ length: MAX_WORK_ITEM_LABELS + 1 }, (_, n) => `l${n}`),
    }),
  ).toContain("at most");
});
