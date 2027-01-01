import { PROFILE_KEPT_ALL_CODE } from "../closeout-spec";
import type { CloseoutResult } from "../core";
import { dashboardIssuePath } from "../dashboard-links";
import type { DecisionDocument, GateResult, ReviewFindings, RulecheckEvaluation } from "./types";

export function formatRulecheckFindings(
  check: RulecheckEvaluation,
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

type SummaryItem = Omit<DecisionDocument["items"][number], "state"> & { state: string };
type SummaryInput = Parameters<typeof formatEvidenceSummary>[0];
type PullRequestSummary = Omit<SummaryInput, "decision" | "taskId" | "exitCode"> &
  Partial<Pick<SummaryInput, "taskId" | "exitCode">> & {
    decision: {
      items: readonly SummaryItem[];
      message?: string;
      warnings?: DecisionDocument["warnings"];
    } | null;
  };

export function formatStoredPullRequestCloseout(summary: string, riskLine: string): string {
  const header =
    /^Closeout: accepted\nTask: [^\n]*\nBase: ([^\n]*)\nHead: ([^\n]*)\nFix attempts: (\d+)\nEvaluations: (\d+)\nExit: (?:none|-?\d+)(?:\n|$)/.exec(
      summary,
    );
  if (!header) return `${summary}\n\n${riskLine}`;
  const [, base = "", head = "", fixAttempts, evaluations] = header;
  const [verdict = "", ...bypasses] = summary.slice(header[0].length).split(/^Bypassed checks:$/m);
  const [notes = "", rows = ""] = verdict.split(/^Items:\n/m, 2);
  const items: SummaryItem[] = [];
  let current: SummaryItem | undefined;
  for (const line of rows.trimEnd().split("\n")) {
    const item = /^- (.+?) \(([^)]+)\): (\w+)(?: attempt (\d+))? — ([\s\S]*)$/.exec(line);
    if (item) {
      const [, id = "", kind = "", state = "", attempt, message = ""] = item;
      current = { id, kind, state, message };
      if (attempt) current.attempt = Number(attempt);
      items.push(current);
    } else if (line.startsWith("rulecheck: ")) {
      current = { id: "rulecheck", kind: "rulecheck", state: "passed", message: line };
      items.push(current);
    } else if (current) {
      current.message += `\n${line}`;
    }
  }
  return formatPullRequestCloseout(
    {
      outcome: "accepted",
      base,
      head,
      fixAttempts: Number(fixAttempts),
      evaluations: Number(evaluations),
      decision: {
        items,
        message: [notes, ...bypasses.map((text) => `Bypassed checks:${text}`)].join("\n").trim(),
      },
    },
    riskLine,
  );
}

export function formatPullRequestCloseout(result: PullRequestSummary, riskLine: string): string {
  const { outcome, head, base, fixAttempts, evaluations } = result;
  const sections = [
    `**Closeout: ${outcome}** at \`${head}\` (base \`${base}\`) · ${fixAttempts} fix attempts · ${evaluations} evaluations · ${riskLine.replace(/^Risk: /, "")}`,
  ];
  const visible: string[] = [];
  const passed: string[] = [];
  const skipped = new Map<string, string[]>();
  let skippedCount = 0;
  for (const { id, kind, state, attempt, message } of result.decision?.items ?? []) {
    if (state === "skipped" && PROFILE_SKIP.test(message)) continue;
    if (kind === "rulecheck" && message.includes("\n")) {
      visible.push(message.replaceAll("<", "&lt;").replaceAll("\n", "  \n"));
    } else if (state === "passed") {
      passed.push(`| ${tableCell(id)} | ${tableCell(compactCiMessage(message))} |`);
    } else if (state === "skipped") {
      const group = skipped.get(message) ?? [];
      group.push(id);
      skipped.set(message, group);
      skippedCount++;
    } else {
      const attemptText = attempt === undefined ? "" : ` attempt ${attempt}`;
      visible.push(
        `- ${id} (${kind}): ${state}${attemptText} — ${message.replace(/\r?\n/g, "\n  ")}`,
      );
    }
  }
  if (visible.length) sections.push(visible.join("\n"));
  if (result.decision?.message) sections.push(result.decision.message);
  if (passed.length)
    sections.push(
      `<details><summary>${passed.length} checks passed</summary>\n\n| Check | Result |\n| --- | --- |\n${passed.join("\n")}\n\n</details>`,
    );
  const profile = [
    ...profileSkipLines(result.decision?.items ?? []),
    ...profileNotes(result.decision),
  ];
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

const PROFILE_SKIP = /^skipped by profile (\S+) of route (.+)$/;

export function profileSkipLines(
  items: readonly { id: string; state: string; message: string }[],
): string[] {
  const groups = new Map<string, string[]>();
  for (const { id, state, message } of items) {
    const match = state === "skipped" ? PROFILE_SKIP.exec(message) : null;
    if (!match) continue;
    const by = `Skipped by profile \`${match[1]}\` of route \`${match[2]}\``;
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

function compactCiMessage(message: string): string {
  const ci = /^from CI run (https?:\/\/[^\s]+|\(no link\)): ([\s\S]*)$/.exec(message);
  if (!ci) return message;
  const [, url = "", jobs = ""] = ci;
  const count = [...jobs.matchAll(/(?:^|, )`[\s\S]*?` [^,]+/g)].length;
  const runId = /\/actions\/runs\/(\d+)(?=\/|[?#]|$)/.exec(url)?.[1];
  const destination = url.replaceAll("(", "%28").replaceAll(")", "%29");
  const run = url === "(no link)" ? url : `[${runId ?? "details"}](${destination})`;
  return `from CI run ${run} (${count} ${count === 1 ? "job" : "jobs"})`;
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
