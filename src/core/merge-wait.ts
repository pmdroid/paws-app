/* Invariant: What a merge waits for, with its numbers. Code and pages read this and never the line beside it, which is only for people. The reason of the wait says the rest. */
export type MergeWaitFact = Readonly<
  | { code: "no_checks" }
  | { code: "checks"; passed: number; total: number }
  | { code: "branch_updated"; main: string }
  | { code: "threads"; open: number }
  /* Why: With `queue` the code host's or Paws' merge queue takes it once it is approved. */
  | { code: "approval" | "changes_requested"; queue?: true }
  | { code: "by_hand"; number: number }
  | { code: "feedback" }
  | { code: "lane"; ahead: number }
  | { code: "host_queue"; position: number | null }
>;
export type MergeWaitCode = MergeWaitFact["code"];

const CODES: Readonly<Record<MergeWaitCode, true>> = {
  no_checks: true,
  checks: true,
  branch_updated: true,
  threads: true,
  approval: true,
  changes_requested: true,
  by_hand: true,
  feedback: true,
  lane: true,
  host_queue: true,
};
export const MERGE_WAIT_CODES = Object.keys(CODES) as readonly MergeWaitCode[];

/* Why: A wait from before the codes has none. It counts as an ordinary wait until its next look saves one. */
export function mergeWaitFact(detail: Readonly<Record<string, unknown>>): MergeWaitFact | null {
  const { fact } = detail;
  const code = typeof fact === "object" && fact !== null && "code" in fact ? fact.code : null;
  return typeof code === "string" && Object.hasOwn(CODES, code) ? (fact as MergeWaitFact) : null;
}

export function checkCounts(checks: readonly { state: string; required: boolean }[]): {
  passed: number;
  total: number;
} {
  const required = checks.filter((check) => check.required);
  const counted = required.length > 0 ? required : checks;
  return {
    passed: counted.filter((check) => check.state === "passed").length,
    total: counted.length,
  };
}
