import type { Finding } from "./types";

export type ReviewRoundSummary = { head: string; findings: number };

export type OpenFinding = {
  severity: string;
  location: string;
  bugClass: string;
  sentence: string;
};

export type ReviewRounds = {
  rounds: ReviewRoundSummary[];
  open: OpenFinding[];
  bugClass: string | null;
};

export const UNCLASSIFIED = "unclassified";

const CLASS_LIMIT = 60;

export function bugClass(explanation: string): string {
  const lead = /^\s*([^:.;\n—]+?)\s*(?::|—| - |\.|;|\n)/.exec(explanation)?.[1]?.trim() ?? "";
  if (lead === "" || lead.length > CLASS_LIMIT) return UNCLASSIFIED;
  return lead.toLowerCase();
}

export function summarizeReviewRounds(
  records: readonly {
    itemId: string;
    head: string;
    attempt: number;
    findings: readonly Finding[];
  }[],
  order?: (head: string) => number,
): ReviewRounds {
  const heads: string[] = [];
  const latest = new Map<string, Map<string, { attempt: number; findings: readonly Finding[] }>>();
  for (const record of records) {
    if (!latest.has(record.head)) {
      heads.push(record.head);
      latest.set(record.head, new Map());
    }
    const byItem = latest.get(record.head)!;
    const prior = byItem.get(record.itemId);
    if (prior === undefined || prior.attempt <= record.attempt)
      byItem.set(record.itemId, { attempt: record.attempt, findings: record.findings });
  }
  if (order) heads.sort((left, right) => order(left) - order(right));
  const findingsAt = (head: string) =>
    [...latest.get(head)!.values()].flatMap((entry) => entry.findings);
  const counts = new Map<string, { heads: Set<string>; count: number; last: number }>();
  heads.forEach((head, index) => {
    for (const finding of findingsAt(head)) {
      const name = bugClass(finding.explanation);
      if (name === UNCLASSIFIED) continue;
      const entry = counts.get(name) ?? { heads: new Set<string>(), count: 0, last: index };
      entry.heads.add(head);
      entry.count += 1;
      entry.last = index;
      counts.set(name, entry);
    }
  });
  const last = heads.at(-1);
  const open: OpenFinding[] =
    last === undefined
      ? []
      : findingsAt(last).map((finding) => ({
          severity: finding.severity,
          location: finding.location,
          bugClass: bugClass(finding.explanation),
          sentence: firstSentence(finding.explanation),
        }));
  const top = [...counts.entries()]
    .filter(
      ([name, entry]) => entry.heads.size >= 2 && open.some((finding) => finding.bugClass === name),
    )
    .sort(([, left], [, right]) => right.count - left.count || right.last - left.last)[0];
  return {
    rounds: heads.map((head) => ({ head, findings: findingsAt(head).length })),
    open,
    bugClass: top?.[0] ?? null,
  };
}

function firstSentence(explanation: string): string {
  const text = explanation.trim().replace(/\s+/g, " ");
  const sentence = /^.+?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
  return sentence.length > 200 ? `${sentence.slice(0, 199)}…` : sentence;
}
