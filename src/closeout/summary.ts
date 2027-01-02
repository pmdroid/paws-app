import { PROFILE_KEPT_ALL_CODE } from "../closeout-spec";
import type { CheckEntry, CheckRecord, CloseoutResult } from "../core";
import { dashboardIssuePath } from "../dashboard-links";
import { bypassSummary } from "./bypass";
import type { DecisionDocument, GateResult, ReviewFindings } from "./types";

export function formatRulecheckFindings(
  check: Required<Pick<CheckEntry, "findings">> & Pick<CheckEntry, "findingsOmitted">,
  itemUrl: string,
): { count: number; lines: string[] } {
  const count = check.findings.length + (check.findingsOmitted ?? 0);
  const lines = check.findings
    .toSorted((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
    .slice(0, 10)
    .map(({ ruleId, path, line, remediation }) =>
      `[${ruleId}] ${path}:${line} — ${remediation}`.replace(/[\r\n]+/g, " "),
    );
  const more = count - lines.length;
  if (more > 0) lines.push(`…and ${more} more on the item page: ${itemUrl}`);
  return { count, lines };
}

export function formatEvidenceSummary(
  result: Pick<
    GateResult,
    | "outcome"
    | "taskId"
    | "base"
    | "head"
    | "fixAttempts"
    | "evaluations"
    | "exitCode"
    | "decision"
    | "rulecheck"
  > & {
    taskLabel?: string;
    rulecheckItemUrl?: string;
  },
): string {
  const lines = [
    `Closeout: ${result.outcome}`,
    `Task: ${result.taskLabel ?? result.taskId}`,
    `Base: ${result.base}`,
    `Head: ${result.head}`,
    `Fix attempts: ${result.fixAttempts}`,
    `Evaluations: ${result.evaluations}`,
    `Exit: ${result.exitCode ?? "none"}`,
  ];
  if (result.decision?.message) lines.push(`Message: ${result.decision.message}`);
  lines.push(...profileNotes(result.decision));
  if (result.decision) {
    lines.push("Items:");
    if (result.decision.items.length === 0) lines.push("- (none)");
    for (const item of result.decision.items) {
      if (item.kind === "rulecheck") {
        lines.push(item.message);
        if (result.rulecheck)
          lines.push(
            ...formatRulecheckFindings(
              result.rulecheck,
              result.rulecheckItemUrl ?? dashboardIssuePath(result.taskLabel ?? result.taskId),
            ).lines,
          );
        continue;
      }
      const attempt = item.attempt === undefined ? "" : ` attempt ${item.attempt}`;
      lines.push(`- ${item.id} (${item.kind}): ${item.state}${attempt} — ${item.message}`);
    }
  }
  return lines.join("\n");
}

/* Why: The notes of Rulecheck stand beside the checks, they are not one. */
export function savedCloseoutResult(
  result: Pick<
    GateResult,
    "outcome" | "base" | "head" | "fixAttempts" | "evaluations" | "decision"
  >,
): CloseoutResult {
  const { outcome, base, head, fixAttempts, evaluations, decision } = result;
  return {
    outcome,
    base,
    head,
    fixAttempts,
    evaluations,
    checks: (decision?.items ?? [])
      .filter((item) => item.kind !== "rulecheck")
      .map(({ id, kind, state, message }) => ({
        id,
        kind,
        state,
        message: message.split("\n", 1)[0]!.trim(),
      })),
  };
}

export function formatPullRequestCloseout(
  record: CheckRecord,
  result: Pick<CloseoutResult, "fixAttempts" | "evaluations"> | null,
  riskLine: string,
  itemUrl: string,
): string {
  const sections = [
    [
      `**Closeout: ${record.result}** at \`${record.commit}\` (base \`${record.base}\`)`,
      ...(result
        ? [`${result.fixAttempts} fix attempts`, `${result.evaluations} evaluations`]
        : []),
      riskLine.replace(/^Risk: /, ""),
    ].join(" · "),
  ];
  const visible: string[] = [];
  const passed: string[] = [];
  const skipped = new Map<string, string[]>();
  let skippedCount = 0;
  for (const check of record.checks) {
    if (check.skippedBy) continue;
    const { id, kind, waiver } = check;
    const message = checkMessage(check, itemUrl);
    if (kind === "rulecheck" && message.includes("\n")) {
      visible.push(message.replaceAll("<", "&lt;").replaceAll("\n", "  \n"));
    } else if (check.result === "passed") {
      passed.push(`| ${tableCell(id)} | ${tableCell(check.ci ? ciText(check.ci) : message)} |`);
    } else if (check.result === "not_needed") {
      const group = skipped.get(message) ?? [];
      group.push(id);
      skipped.set(message, group);
      skippedCount++;
    } else {
      const attemptText = waiver?.attempt === undefined ? "" : ` attempt ${waiver.attempt}`;
      visible.push(
        `- ${id} (${kind}): ${waiver?.state ?? check.result}${attemptText} — ${message.replace(/\r?\n/g, "\n  ")}`,
      );
    }
  }
  if (visible.length) sections.push(visible.join("\n"));
  const notes = [...(record.message ? [`Message: ${record.message}`] : []), ...record.notes];
  if (notes.length) sections.push(notes.join("\n"));
  const waived = record.checks.flatMap(({ id, waiver }) =>
    waiver ? [{ ...waiver, checkIds: [id], actor: waiver.by, head: record.commit }] : [],
  );
  if (waived.length) sections.push(bypassSummary(waived));
  if (passed.length)
    sections.push(
      `<details><summary>${passed.length} checks passed</summary>\n\n| Check | Result |\n| --- | --- |\n${passed.join("\n")}\n\n</details>`,
    );
  const profile = profileSkipLines(record.checks);
  if (profile.length) sections.push(profile.join("\n"));
  if (skippedCount) {
    const groups = Array.from(skipped, ([message, ids]) => {
      const label = message.charAt(0).toUpperCase() + message.slice(1);
      return `- ${label.replace(/\r?\n/g, " ")}: ${ids.join(", ")}`;
    });
    sections.push(
      `<details><summary>${skippedCount} skipped</summary>\n\n${groups.join("\n")}\n\n</details>`,
    );
  }
  return sections.join("\n\n");
}

function checkMessage(check: CheckEntry, itemUrl: string): string {
  const { note, output, findings = [], findingsOmitted } = check;
  const { lines } = formatRulecheckFindings({ findings, findingsOmitted }, itemUrl);
  return [note, ...(output === undefined ? [] : [output]), ...lines].join("\n");
}

export function profileSkipLines(
  checks: readonly { id: string; skippedBy?: CheckEntry["skippedBy"] }[],
): string[] {
  const groups = new Map<string, string[]>();
  for (const { id, skippedBy } of checks) {
    if (!skippedBy) continue;
    const by = `Skipped by profile \`${skippedBy.profile}\` of route \`${skippedBy.route}\``;
    groups.set(by, [...(groups.get(by) ?? []), `\`${id}\``]);
  }
  return Array.from(groups, ([by, ids]) => `${by}: ${ids.join(", ")}.`);
}

export function profileNotes(
  decision: { warnings?: DecisionDocument["warnings"] } | null | undefined,
): string[] {
  return (decision?.warnings ?? [])
    .filter((warning) => warning.code === PROFILE_KEPT_ALL_CODE)
    .map((warning) => warning.message);
}

function tableCell(text: string): string {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll("<", "&lt;")
    .replaceAll("|", "\\|")
    .replace(/\r\n?|\n/g, "<br>");
}

function ciText({ run, jobs }: NonNullable<CheckEntry["ci"]>): string {
  const count = `(${jobs} ${jobs === 1 ? "job" : "jobs"})`;
  if (run === null) return `from CI run (no link) ${count}`;
  const runId = /\/actions\/runs\/(\d+)(?=\/|[?#]|$)/.exec(run)?.[1];
  const destination = run.replaceAll("(", "%28").replaceAll(")", "%29");
  return `from CI run [${runId ?? "details"}](${destination}) ${count}`;
}

export function formatFixFeedback(
  decision: DecisionDocument,
  reviewFindings: ReviewFindings[],
): string {
  const lines = [`Closeout ${decision.decision} at ${decision.head}.`];
  if (decision.message) lines.push(decision.message);
  for (const item of decision.items) {
    if (item.state === "passed" || item.state === "skipped") continue;
    lines.push(`- ${item.id} (${item.kind}): ${item.state} — ${item.message}`);
  }
  const findings = reviewFindingText(reviewFindings);
  if (findings) lines.push(findings);
  return lines.join("\n");
}

export function reviewFindingText(reviewFindings: readonly ReviewFindings[]): string {
  const { lines, omitted } = reviewFindingLines(reviewFindings);
  return [
    ...lines.map(({ itemId, line }) => `- review ${itemId} ${line}`),
    ...(omitted > 0 ? [`- ${omittedFindings(omitted)}`] : []),
  ].join("\n");
}

const FINDING_TEXT_LIMIT = 1000;
const FINDING_LINE_LIMIT = 20;

export function reviewFindingLines(reviewFindings: readonly ReviewFindings[]): {
  lines: Array<{ itemId: string; line: string }>;
  omitted: number;
} {
  const all = reviewFindings.flatMap((review) =>
    review.findings.map((finding) => {
      const old = review.preExisting?.includes(finding)
        ? " Pre-existing code the change did not edit: not required, does not block."
        : "";
      return {
        itemId: review.itemId,
        line: `${finding.severity} at ${finding.location}: ${clip(finding.explanation)} (${clip(finding.evidence)})${old}`,
      };
    }),
  );
  return {
    lines: all.slice(0, FINDING_LINE_LIMIT),
    omitted: Math.max(0, all.length - FINDING_LINE_LIMIT),
  };
}

export function omittedFindings(count: number): string {
  return `${count} more ${count === 1 ? "finding" : "findings"} not shown.`;
}

function clip(text: string): string {
  return text.length > FINDING_TEXT_LIMIT ? `${text.slice(0, FINDING_TEXT_LIMIT)}…` : text;
}
