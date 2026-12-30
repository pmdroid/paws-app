import type { ReviewFindingGroup } from "../acp";
import {
  omittedFindings,
  reviewFindingLines,
  reviewRecordsAt,
  type ReviewFindings,
} from "../closeout";
import { type Finding } from "../closeout-spec";
import { riskLine, type RiskClassification } from "../core";
import {
  acceptedCloseoutReviewsSteps,
  failedCloseoutReviewsSteps,
  type AcceptedCloseoutReviews,
  type Db,
  type WorkItemRecord,
} from "../db";
import { dashboardIssuePath } from "../dashboard-links";

const SEVERITIES: readonly Finding["severity"][] = ["P0", "P1", "P2", "P3"];

export type ReviewRecord = { itemId: string; attempt: number; findings: readonly Finding[] };

const TEXT_LIMIT = 160;

export type OpenFinding = {
  reviewId: string;
  severity: Finding["severity"];
  location: string;
  explanation: string;
  why: "pre-existing" | "below failOn";
  decision?: { decision: "fixed" | "declined"; reason: string; head: string | null };
};

export type OpenItems = {
  match?: {
    points: readonly { verdict: string; choice?: { decision: string } | undefined }[];
  } | null;
  findings: readonly OpenFinding[];
  risk: RiskClassification | null;
  link: string | null;
};

export async function openFindings(
  store: Db,
  item: WorkItemRecord,
  head: string | null,
  pawsRoot: string,
): Promise<OpenFinding[]> {
  const accepted = await store.run((q) => acceptedCloseoutReviewsSteps(q, item.id, head));
  if (accepted === null || accepted.reviews.length === 0) return [];
  const records = await reviewRecordsAt(accepted.taskId, accepted.head, pawsRoot);
  return nonBlockingFindings(accepted.reviews, records);
}

export function acceptedReviewRecords(
  reviews: AcceptedCloseoutReviews["reviews"],
  records: readonly ReviewRecord[],
): Array<{ review: AcceptedCloseoutReviews["reviews"][number]; record: ReviewRecord }> {
  return reviews.flatMap((review) => {
    const record = records
      .filter((entry) => entry.itemId === review.id && entry.attempt === review.attempt)
      .at(-1);
    return record === undefined ? [] : [{ review, record }];
  });
}

export function nonBlockingFindings(
  reviews: AcceptedCloseoutReviews["reviews"],
  records: readonly ReviewRecord[],
): OpenFinding[] {
  return acceptedReviewRecords(reviews, records).flatMap(({ review, record }) => {
    const preExisting = new Set(review.preExisting ?? []);
    return record.findings.flatMap((finding, index): OpenFinding[] => {
      const why = preExisting.has(index)
        ? "pre-existing"
        : review.failOn === null ||
            review.failOn === undefined ||
            !meets(finding.severity, review.failOn)
          ? "below failOn"
          : null;
      if (why === null) return [];
      return [
        {
          reviewId: review.id,
          severity: finding.severity,
          location: finding.location,
          explanation: finding.explanation,
          why,
        },
      ];
    });
  });
}

export async function failedReviewFindings(
  store: Db,
  itemId: string,
  pawsRoot: string,
): Promise<ReviewFindings[]> {
  const failed = await store.run((q) => failedCloseoutReviewsSteps(q, itemId));
  if (failed === null || failed.reviews.length === 0) return [];
  const records = await reviewRecordsAt(failed.taskId, failed.head, pawsRoot);
  return acceptedReviewRecords(failed.reviews, records).map(({ review, record }) => {
    const marked = new Set(review.preExisting ?? []);
    const preExisting = record.findings.filter((_, index) => marked.has(index));
    return {
      itemId: review.id,
      findings: record.findings.filter(
        (finding, index) =>
          marked.has(index) ||
          review.failOn === null ||
          review.failOn === undefined ||
          meets(finding.severity, review.failOn),
      ),
      ...(preExisting.length > 0 ? { preExisting } : {}),
    };
  });
}

export function reviewFindingGroups(reviews: readonly ReviewFindings[]): ReviewFindingGroup[] {
  const { lines, omitted } = reviewFindingLines(reviews);
  const groups: Array<{ reviewId: string; lines: string[] }> = [];
  for (const { itemId, line } of lines) {
    const last = groups.at(-1);
    if (last?.reviewId === itemId) last.lines.push(line);
    else groups.push({ reviewId: itemId, lines: [line] });
  }
  if (omitted > 0) groups.at(-1)?.lines.push(omittedFindings(omitted));
  return groups;
}

export function pawsIssueUrl(
  publicUrl: string | null | undefined,
  item: WorkItemRecord,
): string | null {
  const base = publicUrl?.trim().replace(/\/+$/, "");
  if (!base) return null;
  return `${base}${dashboardIssuePath(item.key)}`;
}

export function openFindingsLine(open: OpenItems): string {
  const points = open.match?.points;
  const line = findingsLine(open);
  if (!points?.length) return line;
  const count = (v: string) =>
    points.filter(
      (p) =>
        (p.choice ? (p.choice.decision === "counts_as_met" ? "met" : "settled") : p.verdict) === v,
    ).length;
  const counts = [
    `${count("met")} met`,
    `${count("missing")} missing`,
    `${count("not_checked")} not checked`,
  ];
  for (const name of ["unclear", "settled"]) if (count(name)) counts.push(`${count(name)} ${name}`);
  return [line, `Acceptance points: ${counts.join(", ")}.`].filter(Boolean).join(" ");
}

function findingsLine(open: OpenItems): string {
  const high = open.risk?.tier === "high";
  if (open.findings.length === 0 && !high) return "";
  const risk = high ? `risk high (${riskLine(open.risk).replace(/^Risk: high — /, "")})` : "";
  const counts = new Map<string, number>();
  for (const finding of sorted(open.findings)) {
    const key = `${finding.severity} ${finding.why}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const count = open.findings.length;
  const findings = `${count} finding${count === 1 ? "" : "s"} still open (${[...counts]
    .map(([key, n]) => `${n} ${key}`)
    .join(", ")})`;
  const lead =
    count === 0
      ? `No findings still open, and ${risk}.`
      : `${findings}${high ? ` and ${risk}` : ""}.`;
  return open.link
    ? `${lead} Check them: ${open.link}`
    : `${lead} Check them on the Paws dashboard.`;
}

export function openFindingsSection(open: OpenItems): string {
  const line = openFindingsLine(open);
  if (line === "") return "";
  return ["## Open findings", line, sorted(open.findings).map(findingLine).join("\n")]
    .filter(Boolean)
    .join("\n\n");
}

function findingLine(finding: OpenFinding): string {
  const text = oneLine(finding.explanation);
  return `- ${finding.severity} ${codeSpan(oneLine(finding.location))}${text ? ` ${inertMarkdown(text)}` : ""} (${inertMarkdown(finding.reviewId)}, ${finding.why}${decisionNote(finding.decision)})`;
}

function decisionNote(decision: OpenFinding["decision"]): string {
  if (!decision) return "";
  if (decision.decision === "declined")
    return `; declined: ${inertMarkdown(oneLine(decision.reason))}`;
  return `; fixed${decision.head ? ` in ${decision.head.slice(0, 7)}` : ""}, pending verification`;
}

export function inertMarkdown(text: string): string {
  return text
    .replace(/[\\`*_[\]<>|~&!]/g, "\\$&")
    .replace(/@/g, "@⁠")
    .replace(/#(?=\w)/g, "#⁠")
    .replace(/:\/\//g, ":⁠//")
    .replace(/\bwww\./gi, (match) => `${match.slice(0, 3)}⁠.`);
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > TEXT_LIMIT ? `${flat.slice(0, TEXT_LIMIT - 1).trimEnd()}…` : flat;
}

function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

export function sorted(findings: readonly OpenFinding[]): OpenFinding[] {
  return [...findings].sort(
    (left, right) =>
      SEVERITIES.indexOf(left.severity) - SEVERITIES.indexOf(right.severity) ||
      (left.why === right.why ? 0 : left.why === "pre-existing" ? -1 : 1),
  );
}

function meets(severity: Finding["severity"], failOn: Finding["severity"]): boolean {
  return SEVERITIES.indexOf(severity) <= SEVERITIES.indexOf(failOn);
}
