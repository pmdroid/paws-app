import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { WorkItemRecord } from "../../../db";
import type { StatusVerdict } from "../contract";
import { journalCaught } from "../journal";
import { rulecheckCheck } from "../rulecheck-report";

const REPORT_LIMIT_BYTES = 256 * 1024;

const reportSchema = z.object({
  taskId: z.string(),
  base: z.string(),
  head: z.string(),
  rulecheck: z.object({
    mode: z.enum(["shadow", "enforce"]),
    outcome: z.enum(["clean", "findings", "unjudged"]),
    findings: z.array(
      z.object({
        ruleId: z.string(),
        path: z.string(),
        line: z.number(),
        column: z.number(),
        remediation: z.string(),
      }),
    ),
    findingsOmitted: z.number().int().nonnegative().optional(),
    baselineAllowed: z.literal(true).optional(),
    reason: z.string().optional(),
  }),
});

export function readRulecheckReport(pawsHome: string, record: WorkItemRecord) {
  const name = record.linearIdentifier;
  const taskId =
    record.taskKey && !record.taskKey.startsWith("initial:")
      ? `${name.slice(0, 54)}-${record.id}`
      : name;
  if (!/^[\w.-]+$/.test(taskId) || taskId === "." || taskId === "..") return undefined;
  try {
    const path = join(pawsHome, "runs", taskId, "closeout-verdict.json");
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > REPORT_LIMIT_BYTES) return undefined;
    const report = reportSchema.safeParse(JSON.parse(readFileSync(path, "utf8"))).data;
    return report?.taskId === taskId
      ? { ...report, recordedAt: stat.mtime.toISOString() }
      : undefined;
  } catch (error) {
    journalCaught(error, "rulecheck.readVerdictReport", record.id);
    return undefined;
  }
}

export function withRulecheckCheck(
  verdict: StatusVerdict,
  report: ReturnType<typeof readRulecheckReport>,
): StatusVerdict {
  if (
    !report ||
    !verdict.sealed ||
    report.base !== verdict.baseSha ||
    report.head !== verdict.headSha
  )
    return verdict;
  const check = rulecheckCheck(report.rulecheck);
  const checks = [check, ...verdict.checks];
  return {
    ...verdict,
    checks,
    ...(verdict.attempts && {
      attempts: verdict.attempts.map((attempt, index, attempts) =>
        index === attempts.length - 1 ? { ...attempt, checks } : attempt,
      ),
    }),
  };
}
