import { expect, test } from "bun:test";
import { freezeAcceptance } from "./acceptance";

function snapshot(
  description: string,
  acceptanceCriteria: string | null = null,
  source: string | null = "linear",
) {
  return freezeAcceptance({
    issue: {
      source,
      issueId: "1",
      identifier: "A",
      title: "Sort",
      description,
      acceptanceCriteria,
    },
    epic: null,
  });
}

test("acceptance lists have stable ids and a digest over ordered scenarios", () => {
  const first = snapshot("## Done\n- [ ] Sort\n* Keep ties\n## Notes\n- Omit");
  expect(first.scenarios).toEqual([
    { id: "scenario-1", text: "Sort" },
    { id: "scenario-2", text: "Keep ties" },
  ]);
  expect(first.hash).toMatch(/^[a-f0-9]{64}$/);
  expect(snapshot("## Acceptance\r\n1. Sort\r\n2. Keep ties")).toEqual(first);
  expect(snapshot("## Done\n- Keep ties\n- Sort").hash).not.toBe(first.hash);
});

test("Given starts a new scenario and code samples cannot introduce acceptance", () => {
  const body =
    "~~~\n## Done\n- Ignore\n~~~\n## Acceptance\nGiven A\nWhen B\nThen C\nGiven D\nWhen E\nThen F";
  expect(snapshot(body).scenarios.map((s) => s.text)).toEqual([
    "Given A\nWhen B\nThen C",
    "Given D\nWhen E\nThen F",
  ]);
  expect(snapshot(body, null, null).scenarios).toEqual([]);
  expect(snapshot(body, "Keep ties", null).scenarios).toEqual([
    { id: "scenario-1", text: "Keep ties" },
  ]);
  expect(snapshot("## Notes\n- Ignore").scenarios).toEqual([]);
});
