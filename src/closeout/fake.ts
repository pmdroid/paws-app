import type { CloseoutDecision, CloseoutGate, CloseoutRunInput, CloseoutVerdict } from "./gate";

export type FakeCloseoutGate = CloseoutGate & {
  runs: CloseoutRunInput[];
  decisions: CloseoutRunInput[];
  next: CloseoutVerdict;
  decided?: CloseoutVerdict;
  held?: Promise<void>;
};

export function createFakeCloseoutGate(decision: CloseoutDecision = "accepted"): FakeCloseoutGate {
  const runs: CloseoutRunInput[] = [];
  const decisions: CloseoutRunInput[] = [];
  const gate: FakeCloseoutGate = {
    runs,
    decisions,
    next: { decision, exhausted: false, summary: `fake ${decision}` },
    async run(input) {
      runs.push(input);
      await gate.held;
      return gate.next;
    },
    async decide(input) {
      decisions.push(input);
      return gate.decided ?? gate.next;
    },
  };
  return gate;
}
