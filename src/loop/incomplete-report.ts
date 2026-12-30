import { z } from "zod";
import { rulecheckPasses, type RulecheckResult } from "../closeout-spec";
import { journalCaught } from "../journal";

export function incompleteReport(report: string, skipped: readonly string[]): string | undefined {
  try {
    const parsed = JSON.parse(report) as {
      required?: { id?: string; kind?: string; status?: string; result?: { exitCode?: unknown } }[];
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
      (entry) =>
        entry.kind === "command" &&
        entry.status !== "skipped" &&
        !entry.result &&
        !skipped.includes(entry.id ?? ""),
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

const rulecheckResult = z
  .object({
    outcome: z.enum(["clean", "findings", "unjudged"]),
    findings: z
      .array(
        z.object({
          path: z.string().min(1).max(300),
          line: z.number().int().nonnegative(),
          column: z.number().int().nonnegative(),
          ruleId: z.string().min(1).max(300),
          remediation: z.string().max(300),
          severity: z.enum(["P0", "P1", "P2", "P3"]).optional(),
        }),
      )
      .max(20),
    findingsOmitted: z.number().int().nonnegative().optional(),
    baselineAllowed: z.literal(true).optional(),
    version: z.string().trim().min(1).max(128).nullable(),
    stderrTail: z.string().max(2000),
    reason: z.string().max(2000).optional(),
  })
  .refine((value) => {
    if (value.outcome === "findings") return value.version !== null && value.findings.length > 0;
    return (
      !value.findings.length &&
      !value.findingsOmitted &&
      !value.baselineAllowed &&
      (value.outcome === "unjudged" || value.version !== null)
    );
  });

export function readRulecheckResult(report: string): RulecheckResult | undefined {
  try {
    return rulecheckResult.safeParse(JSON.parse(report)?.rulecheck).data;
  } catch (error) {
    journalCaught(error, "orchestrator.readRulecheckResult.parse", null);
    return undefined;
  }
}

export function reusableRulecheck(
  stdout: string,
  mode: "shadow" | "enforce",
): RulecheckResult | undefined {
  try {
    const result = rulecheckResult.safeParse(JSON.parse(stdout)).data;
    return result && result.outcome !== "unjudged" && rulecheckPasses(result, mode)
      ? result
      : undefined;
  } catch (error) {
    journalCaught(error, "orchestrator.reusableRulecheck.parse", null);
    return undefined;
  }
}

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
