import { expect, test } from "bun:test";
import { subIssueId, planProjectIssueId } from "./legacy-ids";

test.each(
  [
    ["e8d2a256-712f-407a-9145-a892dfebb25d", "979c72ed-ecdd-4e75-a960-d0a6331eae4f"],
    ["87243670-6f5c-488e-a05e-eb5bfce945f0", "003675be-a175-4be2-af66-3944ed953d30"],
    ["f67fe6fd-327f-4fcc-92b7-58b366d6f5e9", "6418add3-d5a3-4b74-bec7-795c4535ed4a"],
  ].map(([part, project], index) => ({ index, part, project })),
)("queued work can still find filed part $index", ({ index, part, project }) => {
  expect(subIssueId("split:abc", index)).toBe(part!);
  expect(planProjectIssueId("split:abc", index)).toBe(project!);
});
