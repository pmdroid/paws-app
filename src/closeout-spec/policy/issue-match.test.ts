import { expect, test } from "bun:test";
import { loadMemoryPolicy, PUBLIC_POLICY_PATH } from "./resolve";

function load(...settings: string[]) {
  const skill = ".agents/skills/review/SKILL.md";
  const items = settings
    .map(
      (setting, i) => `  - id: review-${i}
    kind: review
    gate: beforePR
    skill: ${skill}
    independence: { differentSession: true, differentModel: false }
    failOn: P1
    ${setting ? "issueMatch: " + setting : ""}`,
    )
    .join("\n");
  const result = loadMemoryPolicy(
    new Map([
      [PUBLIC_POLICY_PATH, Buffer.from('specVersion: "0.1"\nitems:\n' + items)],
      [skill, Buffer.from("Review.")],
    ]),
  );
  if (!result.ok) return result.message;
  if (result.absent) throw new Error("Missing policy");
  return result.policy.items.map((item) => ("issueMatch" in item ? item.issueMatch : null));
}

test("one review judges issue match by default or by explicit assignment", () => {
  expect(load("", "")).toEqual(["inform", "off"]);
  expect(load("", "inform")).toEqual(["off", "inform"]);
  expect(load("off")).toEqual(["off"]);
  expect(load("inform", "inform")).toMatch(/review-0.*review-1/);
  expect(load("surprise")).toContain("issueMatch");
});
