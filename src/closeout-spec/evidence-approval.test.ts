import { describe, expect, test } from "bun:test";
import { parsePolicy } from "./policy/document";

function policyText(extra: string[]): string {
  return [
    'specVersion: "0.1"',
    "items:",
    "  - id: visual-proof",
    "    kind: evidence",
    "    gate: beforePR",
    '    paths: ["src/dashboard/**", "landing/**"]',
    ...extra,
    "",
  ].join("\n");
}

describe("approval: human in the policy", () => {
  test("is refused on an evidence item, with its line and what to write instead", () => {
    const parsed = parsePolicy(policyText(["    approval: human"]));
    if (parsed.ok) throw new Error("The policy was accepted");
    expect(parsed.line).toBe(7);
    for (const part of [
      "item visual-proof",
      "remove approval: human",
      "kind: agent-pictures",
      "after: [visual-proof]",
      "evidence: visual-proof",
    ])
      expect(parsed.message).toContain(part);
  });

  test("rejects any other approval", () => {
    expect(parsePolicy(policyText(["    approval: robot"])).ok).toBe(false);
  });
});
