import { readdirSync, readFileSync, statSync } from "node:fs";
import { repositoryIdOf } from "../../../core";
import { join, relative, sep } from "node:path";
import {
  latestMatchSteps,
  getWorkItemRepositorySteps,
  listCloseoutProgressSteps,
  reviewFindingIssuesSteps,
  reviewFindingKey,
  type Db,
  type CloseoutProgressRecord,
  type CloseoutStepRecord,
} from "../../../db";
import { redactCloseoutText } from "../../../runner-transcripts";
import {
  REVIEW_SEVERITIES,
  type ReviewSeverity,
  type StatusReview,
  type StatusReviewFinding,
  type StatusReviewRound,
} from "../contract";

const RECORD_LIMIT_BYTES = 4 * 1024 * 1024;

type StoredFinding = Pick<
  StatusReviewFinding,
  "severity" | "location" | "explanation" | "evidence"
>;

type StoredReview = {
  path: string;
  itemId: string;
  base: string;
  head: string;
  attempt: number;
  findings: StoredFinding[];
  writtenAt: number;
};

export function reviewsOf(
  progress: readonly CloseoutProgressRecord[],
  pawsHome: string,
  env: NodeJS.ProcessEnv,
): StatusReview[] {
  const steps = new Map<string, CloseoutStepRecord>();
  const failOn = new Map<string, ReviewSeverity>();
  for (const row of [...progress].sort((left, right) => left.updatedAt - right.updatedAt)) {
    for (const step of row.steps) {
      if (step.kind !== "review") continue;
      if (step.evidencePath) steps.set(`${row.taskId}\n${step.evidencePath}`, step);
      if (step.failOn) failOn.set(step.id, step.failOn);
    }
  }
  const byItem = new Map<string, Array<{ stored: StoredReview; step?: CloseoutStepRecord }>>();
  for (const task of new Set(progress.map((row) => row.taskId))) {
    for (const stored of storedReviews(evidenceDir(pawsHome, task))) {
      const entries = byItem.get(stored.itemId) ?? [];
      entries.push({ stored, step: steps.get(`${task}\n${stored.path}`) });
      byItem.set(stored.itemId, entries);
    }
  }
  return [...byItem.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, entries]) => {
      entries.sort(
        (left, right) =>
          left.stored.writtenAt - right.stored.writtenAt ||
          left.stored.attempt - right.stored.attempt,
      );
      const rounds: StatusReviewRound[] = [];
      for (const { stored, step } of entries) {
        const limit = step?.failOn ?? failOn.get(id) ?? null;
        const preExisting = new Set(step?.preExisting ?? []);
        const findings = stored.findings.map((finding, index) => {
          const old = preExisting.has(index);
          return {
            ...redacted(finding, env),
            preExisting: old,
            blocking: !old && limit !== null && meets(finding.severity, limit),
            since: null,
          };
        });
        rounds.push({
          attempt: stored.attempt,
          baseSha: stored.base,
          headSha: stored.head,
          failOn: limit,
          ...against(findings, rounds.at(-1)?.findings),
        });
      }
      return { id, rounds };
    });
}

export async function itemReviews(
  store: Db,
  itemId: string,
  pawsHome: string,
  env: NodeJS.ProcessEnv,
  progress?: readonly CloseoutProgressRecord[],
  canRead: (id: string) => boolean = (id) => id === itemId,
): Promise<StatusReview[]> {
  const reviews = reviewsOf(
    (progress ?? (await store.run(listCloseoutProgressSteps))).filter(
      (row) => row.itemId === itemId,
    ),
    pawsHome,
    env,
  );
  const bound = await store.run((q) => getWorkItemRepositorySteps(q, itemId));
  if (bound === null || reviews.length === 0) return reviews;
  const repository = repositoryIdOf(bound);
  const keyOf = (finding: StatusReviewFinding) =>
    finding.preExisting
      ? reviewFindingKey({ repository, location: finding.location, text: finding.explanation })
      : null;
  const all = reviews.flatMap((review) =>
    review.rounds.flatMap((round) => [...round.findings, ...round.fixed]),
  );
  const filed = await store.run((q) =>
    reviewFindingIssuesSteps(
      q,
      all.map(keyOf).filter((key) => key !== null),
    ),
  );
  if (filed.size === 0) return reviews;
  const mark = (finding: StatusReviewFinding): StatusReviewFinding => {
    const key = keyOf(finding);
    const issue = key === null ? undefined : filed.get(key);
    return issue?.itemId && canRead(issue.itemId)
      ? { ...finding, filed: { identifier: issue.identifier, url: issue.url } }
      : finding;
  };
  return reviews.map((review) => ({
    ...review,
    rounds: review.rounds.map((round) => ({
      ...round,
      findings: round.findings.map(mark),
      fixed: round.fixed.map(mark),
    })),
  }));
}

function against(
  findings: StatusReviewFinding[],
  previous: readonly StatusReviewFinding[] | undefined,
): Pick<StatusReviewRound, "findings" | "fixed"> {
  if (previous === undefined) return { findings, fixed: [] };
  const left = new Map<string, StatusReviewFinding[]>();
  for (const finding of previous) {
    const key = findingKey(finding.location);
    left.set(key, [...(left.get(key) ?? []), finding]);
  }
  const marked = findings.map((finding): StatusReviewFinding => {
    const bucket = left.get(findingKey(finding.location));
    return { ...finding, since: bucket?.shift() === undefined ? "new" : "open" };
  });
  const fixed = [...left.values()]
    .flat()
    .map((finding) => ({ ...finding, blocking: false, since: null }));
  return { findings: marked, fixed };
}

function findingKey(location: string): string {
  let key = location.trim();
  for (let index = 0; index < 2; index += 1) {
    const colon = key.lastIndexOf(":");
    if (colon <= 0 || !/^[0-9]+$/.test(key.slice(colon + 1))) break;
    key = key.slice(0, colon);
  }
  return key;
}

function meets(severity: ReviewSeverity, failOn: ReviewSeverity): boolean {
  return REVIEW_SEVERITIES.indexOf(severity) <= REVIEW_SEVERITIES.indexOf(failOn);
}

function redacted(finding: StoredFinding, env: NodeJS.ProcessEnv): StoredFinding {
  return {
    severity: finding.severity,
    location: redactCloseoutText(finding.location, env),
    explanation: redactCloseoutText(finding.explanation, env),
    evidence: redactCloseoutText(finding.evidence, env),
  };
}

function evidenceDir(pawsHome: string, taskId: string): string {
  const safe = taskId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);
  return join(pawsHome, "closeout", "evidence", safe);
}

function storedReviews(dir: string): StoredReview[] {
  const found: StoredReview[] = [];
  const walk = (folder: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return;
    }
    for (const name of names) {
      const file = join(folder, name);
      let stat;
      try {
        stat = statSync(file);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (depth < 12) walk(file, depth + 1);
        continue;
      }
      if (!name.endsWith(".json") || !stat.isFile() || stat.size > RECORD_LIMIT_BYTES) continue;
      const stored = readReview(file, stat.mtimeMs);
      if (stored) found.push({ ...stored, path: relative(dir, file).split(sep).join("/") });
    }
  };
  walk(join(dir, "evidence"), 0);
  return found;
}

function readReview(file: string, writtenAt: number): Omit<StoredReview, "path"> | null {
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(body) || body.recordType !== "review") return null;
  const { itemId, base, head, attempt, findings } = body;
  if (typeof itemId !== "string" || typeof base !== "string" || typeof head !== "string") {
    return null;
  }
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1) return null;
  if (!Array.isArray(findings)) return null;
  const read = findings.map(readFinding);
  if (read.some((finding) => finding === null)) return null;
  return { itemId, base, head, attempt, findings: read as StoredFinding[], writtenAt };
}

function readFinding(input: unknown): StoredFinding | null {
  if (!isRecord(input)) return null;
  const { severity, location, explanation, evidence } = input;
  if (!REVIEW_SEVERITIES.includes(severity as ReviewSeverity)) return null;
  if (typeof location !== "string" || typeof explanation !== "string") return null;
  if (typeof evidence !== "string") return null;
  return { severity: severity as ReviewSeverity, location, explanation, evidence };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function issueMatchFor(store: Db, itemId: string, env: NodeJS.ProcessEnv) {
  const match = await store.run((q) => latestMatchSteps(q, itemId));
  if (!match) return undefined;
  const clean = (value: string) => redactCloseoutText(value, env);
  return {
    itemId,
    review: match.review,
    points: match.points.map(({ id, text, choice, verdict, reason, proof }) => ({
      id,
      text: clean(text),
      verdict,
      reason: clean(reason),
      ...(proof ? { proof: clean(proof) } : {}),
      ...(choice
        ? {
            choice: {
              decision: choice.decision,
              by: choice.by,
              at: new Date(choice.at).toISOString(),
            },
          }
        : {}),
    })),
    notAskedFor: match.notAskedFor.map(({ location, what }) => ({
      location: clean(location),
      what: clean(what),
    })),
  };
}
