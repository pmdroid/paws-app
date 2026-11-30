import {
  getImprovementSteps,
  listImprovementProposalsSteps,
  listImprovementsSteps,
  listRetroEvidenceSteps,
  type Improvement,
  type ImprovementProposal,
  type ImprovementSourceKind,
  type ImprovementVerificationState,
  type Q,
  type Steps,
} from "../db";
import { parseRetroEvidenceRef } from "./evidence-ref";

export type ImprovementAccess = {
  workspaceId: string;
  repositories?: readonly string[];
  sessionIds?: readonly string[];
  retroEvidence?: (q: Q, retroId: string) => Steps<ReadonlySet<string> | null>;
};

export type InboxLifecycle = "needs_review" | "pending" | "linked" | "rejected";

export type KnownIssue = {
  id: string | null;
  identifier: string | null;
  url: string | null;
  origin: "decision";
};

export type InboxItem = {
  improvement: Improvement;
  sourceKind: ImprovementSourceKind;
  sourceKeys: string[];
  proposal: ImprovementProposal;
  criterion: string | null;
  lifecycle: InboxLifecycle;
  issue: KnownIssue | null;
  verification: ImprovementVerificationState;
};

function allowedRepository(access: ImprovementAccess, repository: string): boolean {
  return (
    access.repositories === undefined ||
    access.repositories.some((r) => r.toLowerCase() === repository.toLowerCase())
  );
}

function lifecycleOf(improvement: Improvement): InboxLifecycle {
  if (improvement.reviewState === "rejected") return "rejected";
  if (improvement.issue) return "linked";
  if (improvement.reviewState === "accepted") return "pending";
  return "needs_review";
}

function issueOf(improvement: Improvement): KnownIssue | null {
  if (improvement.issue)
    return {
      id: improvement.issue.id,
      identifier: improvement.issue.identifier,
      url: improvement.issue.url,
      origin: "decision",
    };
  return null;
}

export function* listInboxItemsSteps(
  q: Q,
  access: ImprovementAccess,
  improvementId?: string,
): Steps<InboxItem[]> {
  const evidence = new Map<string, Map<string, string>>();
  function* retroEvidenceSteps(retroId: string) {
    if (!evidence.has(retroId))
      evidence.set(
        retroId,
        new Map(
          (yield* listRetroEvidenceSteps(q, retroId)).map((e) => [e.evidenceId, e.repository]),
        ),
      );
    return evidence.get(retroId)!;
  }
  const result: InboxItem[] = [];
  const improvements =
    improvementId === undefined
      ? yield* listImprovementsSteps(q, access.workspaceId)
      : [yield* getImprovementSteps(q, improvementId)].filter(
          (found): found is Improvement => found?.workspaceId === access.workspaceId,
        );
  for (const improvement of improvements) {
    if (!allowedRepository(access, improvement.repository)) continue;
    const proposals = yield* listImprovementProposalsSteps(q, improvement.id);
    const proposal = proposals.at(-1);
    if (proposal?.source.kind !== "retro_item") continue;
    const sourceKind = proposal.source.kind;
    const sourceKeys = [...new Set(proposals.map((p) => p.source.key))];
    let visible = proposal.evidence.length > 0;
    for (const ref of proposal.evidence) {
      if (!visible) break;
      const parsed = parseRetroEvidenceRef(ref);
      if (!parsed) {
        visible = false;
        break;
      }
      const { retroId, evidenceId } = parsed;
      const repository = (yield* retroEvidenceSteps(retroId)).get(evidenceId);
      visible =
        repository !== undefined &&
        allowedRepository(access, repository) &&
        (access.retroEvidence === undefined ||
          (yield* access.retroEvidence(q, retroId))?.has(evidenceId) === true);
    }
    if (!visible) continue;
    result.push({
      improvement,
      sourceKind,
      sourceKeys,
      proposal,
      criterion: proposal.verificationCriterion.trim() || null,
      lifecycle: lifecycleOf(improvement),
      issue: issueOf(improvement),
      verification: improvement.verificationState,
    });
  }
  return result;
}

export type InboxCounts = {
  total: number;
  needsReview: number;
  daily: number;
  weekly: number;
  linked: number;
  missingCriterion: number;
};

export function inboxCounts(items: readonly InboxItem[]): InboxCounts {
  return {
    total: items.length,
    needsReview: items.filter((i) => i.lifecycle === "needs_review").length,
    daily: items.filter((i) => i.sourceKind === "daily_finding").length,
    weekly: items.filter((i) => i.sourceKind === "retro_item").length,
    linked: items.filter((i) => i.lifecycle === "linked").length,
    missingCriterion: items.filter((i) => i.lifecycle === "needs_review" && !i.criterion).length,
  };
}
