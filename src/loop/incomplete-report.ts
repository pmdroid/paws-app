import { z } from "zod";
import type { RulecheckResult } from "../closeout-spec";
import { journalCaught } from "../journal";

export function incompleteReport(report: string, skipped: readonly string[]): string | undefined {
  try {
    const parsed = JSON.parse(report) as {
      required?: { id?: string; kind?: string; result?: { exitCode?: unknown } }[];
      rules?: unknown[];
      blocked?: unknown;
    };
    const required = Array.isArray(parsed.required) ? parsed.required : [];
    if (required.length === 0 && !(Array.isArray(parsed.rules) && parsed.rules.length > 0))
      return typeof parsed.blocked === "string"
        ? `the policy was unavailable: ${parsed.blocked}`
        : "the runner's Closeout listed no checks";
    if (required.some((entry) => entry.result && entry.result.exitCode !== 0)) return undefined;
    const unstarted = required.find(
      (entry) => entry.kind === "command" && !entry.result && !skipped.includes(entry.id ?? ""),
    );
    return unstarted ? `no result for ${unstarted.id} (it never started)` : undefined;
  } catch (caughtError18) {
    journalCaught(caughtError18, "orchestrator.incompleteReport.parse", null);
    return "the runner's Closeout report is unreadable";
  }
}

export function listsNoChecks(report: string): boolean {
  return incompleteReport(report, []) === "the runner's Closeout listed no checks";
}

const rulecheckResult = z.object({
  outcome: z.enum(["clean", "findings", "unjudged"]),
  findings: z.array(
    z.object({
      path: z.string(),
      line: z.number(),
      column: z.number(),
      ruleId: z.string(),
      remediation: z.string(),
    }),
  ),
  findingsOmitted: z.number().int().nonnegative().optional(),
  version: z.string().nullable(),
  stderrTail: z.string(),
  reason: z.string().optional(),
});

export function readRulecheckResult(report: string): RulecheckResult | undefined {
  try {
    return rulecheckResult.safeParse(JSON.parse(report)?.rulecheck).data;
  } catch (error) {
    journalCaught(error, "orchestrator.readRulecheckResult.parse", null);
    return undefined;
  }
}

/**
 * The agent's recorded Rulecheck result Closeout may reuse: a clean one, or findings in `shadow`
 * mode. In `enforce` mode the checks command runs Rulecheck again and stops on findings first.
 */
export function reusableRulecheck(
  stdout: string,
  mode: "shadow" | "enforce",
): RulecheckResult | undefined {
  try {
    const result = rulecheckResult.safeParse(JSON.parse(stdout)).data;
    return result?.outcome === "clean" || (result?.outcome === "findings" && mode === "shadow")
      ? result
      : undefined;
  } catch (error) {
    journalCaught(error, "orchestrator.reusableRulecheck.parse", null);
    return undefined;
  }
}

/** The runner's report with the reused Rulecheck result, unless the runner ran Rulecheck itself. */
export function withRulecheck(report: string, result: RulecheckResult): string {
  try {
    const parsed = JSON.parse(report) as Record<string, unknown> | null;
    if (parsed && typeof parsed === "object" && parsed.rulecheck === undefined)
      return JSON.stringify({ ...parsed, rulecheck: result });
  } catch (error) {
    journalCaught(error, "orchestrator.withRulecheck.parse", null);
  }
  return report;
}
