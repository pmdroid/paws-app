import { acceptPoint } from "./acceptance";
import { send, readBody, ContractResponseError } from "../http-contract";
import { findingContract as contract } from "./http-contracts";
import {
  workspaceMemberUsable,
  auditWorkspaceAccessSteps,
  alreadyFiledFindingSteps,
  claimReviewFindingIssueSteps,
  getReviewFindingIssueSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  followUpAccessibleSteps,
  linearSessionClientIdSteps,
  workspaceSessionIdsSteps,
  ITEM_DEPENDENCY,
  itemVisibleWith,
  listWorkItemsSteps,
  reviewFindingKey,
  reviewFindingPlace,
  saveReviewFindingIssueSteps,
  type Db,
  workspaceMemberSteps,
  type Q,
  type ReviewFindingIssue,
  type Steps,
  type WorkItemRecord,
  type WorkspaceSession,
} from "../db";
import { repositoryIdOf } from "../core";
import { journalCaught } from "../journal";
import { saveFollowUpsSteps } from "../follow-ups";
import { ACCEPTANCE_PATH, FINDING_ISSUE_PATH, type StatusReview } from "../dashboard";
import { validWorkspaceCsrf } from "../workspace";
import { findingIssueDescription, findingIssueTitle } from "./body";
import { dashboardIssuePath } from "../dashboard-links";

export const FINDING_ISSUE_FILERS =
  "Only an active member of this Paws workspace can save a finding as a follow-up.";

export type FindingIssueRouteOptions = {
  db: Db;
  reviews: (itemId: string) => Promise<StatusReview[]>;
  now?: () => number;
};

export type FindingIssueAccess = {
  principal: { workspaceId: string; userId: string };
  session: WorkspaceSession;
  /* Invariant: The workspace origin: an unsafe request must come from it, and links back point to
   * it.
   */
  origin: string;
  sessionIds: readonly string[];
};

export function createFindingIssueRoute(options: FindingIssueRouteOptions) {
  const now = options.now ?? Date.now;
  return async function handleFindingIssueRequest(
    request: Request,
    access: FindingIssueAccess | undefined,
  ): Promise<Response | null> {
    if (new URL(request.url).pathname === ACCEPTANCE_PATH)
      return acceptPoint(options.db, request, access, now());
    if (new URL(request.url).pathname !== FINDING_ISSUE_PATH) return null;
    if (access === undefined) return send(contract, 401, { error: "Sign in to Paws." });
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    const store = options.db;
    const { principal } = access;
    const refuse = async (subject: string, error: string) => {
      const audit = {
        workspaceId: principal.workspaceId,
        userId: principal.userId,
        action: "access.denied",
        subject,
        now: now(),
      };
      await store.run((q) => auditWorkspaceAccessSteps(q, audit));
      return send(contract, 403, { error });
    };
    if (
      request.headers.get("origin") !== access.origin ||
      !validWorkspaceCsrf(request, access.session)
    )
      return refuse(FINDING_ISSUE_PATH, "A valid CSRF token is required.");
    const member = await store.run((q) =>
      workspaceMemberSteps(q, principal.workspaceId, principal.userId),
    );
    if (!workspaceMemberUsable(member)) return refuse(FINDING_ISSUE_PATH, FINDING_ISSUE_FILERS);
    const body = await readBody(
      contract,
      new Request(request, { headers: { "content-type": "application/json" } }),
      25 * 1024 * 1024,
    ).catch(() => null);
    if (!body)
      return send(contract, 400, {
        error: "Send the issue, the review, and the finding's location and text.",
      });
    const { itemId, reviewId, location, explanation } = body;
    const item = await store.run((q) => visibleItemSteps(q, itemId, access));
    if (item === null) return send(contract, 404, { error: "Issue not found." });
    const found = latestPreExisting(
      await options.reviews(item.id),
      reviewId,
      location,
      explanation,
    );
    if (found === null)
      return send(contract, 409, {
        error: "That pre-existing finding is not on this issue. Refresh the issue.",
      });
    const bound = await store.run((q) => getWorkItemRepositorySteps(q, item.id));
    if (bound === null)
      return send(contract, 409, { error: "Paws does not know this issue's repository." });
    const repository = repositoryIdOf(bound);
    const key = reviewFindingKey({ repository, location, text: explanation });
    const place = reviewFindingPlace(location);
    if (key === null || place === null)
      return send(contract, 409, { error: "The finding names no line." });
    const description = findingIssueDescription({
      finding: found.finding,
      reviewId,
      headSha: found.headSha,
      repository,
      identifier: item.key,
      pageUrl: `${access.origin.replace(/\/+$/, "")}${dashboardIssuePath(item.key)}`,
    });
    const followUp = {
      key,
      finding: { repository, location, text: explanation },
      place,
      title: findingIssueTitle(explanation),
      description,
    };
    try {
      const kept = await store.transaction((q) =>
        keepFindingSteps(q, item, followUp, access, principal, now()),
      );
      return send(contract, 200, kept);
    } catch (error) {
      if (error instanceof ContractResponseError) throw error;
      if (error instanceof NotKept) return send(contract, 409, { error: error.message });
      journalCaught(error, "finding-issues.keep", item.id);
      return send(contract, 500, { error: "Paws did not keep the follow-up." });
    }
  };
}

class NotKept extends Error {}

type KeptFinding = {
  key: string;
  finding: { repository: string; location: string; text: string };
  place: { path: string; lines: string };
  title: string;
  description: string;
};

function* keepFindingSteps(
  q: Q,
  item: WorkItemRecord,
  kept: KeptFinding,
  access: FindingIssueAccess,
  principal: FindingIssueAccess["principal"],
  at: number,
): Steps<ReturnType<typeof reply>> {
  const claim = {
    key: kept.key,
    finding: kept.finding,
    itemId: item.id,
    by: principal.userId,
    now: at,
  };
  yield* claimReviewFindingIssueSteps(q, claim);
  // Security: A finding key can recur in another team's review of the same repository.
  const stored = yield* getReviewFindingIssueSteps(q, kept.key);
  if (stored && !stored.itemId) throw new NotKept("That finding is no longer available.");
  for (const id of new Set([item.id, stored?.itemId ?? item.id])) {
    const source = yield* getWorkItemSteps(q, id);
    const client = source?.sessionKey
      ? yield* linearSessionClientIdSteps(q, source.sessionKey)
      : null;
    const scope = client
      ? yield* workspaceSessionIdsSteps(q, principal.workspaceId, principal.userId, client)
      : access.sessionIds;
    if (
      !source ||
      !itemVisibleWith(source, access.sessionIds) ||
      !itemVisibleWith(source, scope) ||
      !(yield* followUpAccessibleSteps(q, id, principal))
    )
      throw new NotKept("That finding is no longer available.");
  }
  if (stored) return reply(stored, false);
  if (yield* alreadyFiledFindingSteps(q, [kept.finding]))
    throw new NotKept("This finding already has work. Refresh the Findings page.");
  const saved = yield* saveFollowUpsSteps(q, {
    originItemId: item.id,
    kind: "finding",
    key: `finding:${kept.key}`,
    drafts: [
      {
        title: kept.title,
        description: kept.description,
        acceptanceCriteria: ["The finding is fixed."],
        blockedBy: [],
      },
    ],
    actor: principal,
    now: at,
  });
  if (!saved.ok) throw new NotKept(saved.refusal.message);
  const followUp = saved.items[0]!;
  const row = yield* saveReviewFindingIssueSteps(q, {
    key: kept.key,
    repository: kept.finding.repository,
    path: kept.place.path,
    lines: kept.place.lines,
    sourceKind: ITEM_DEPENDENCY,
    sourceRef: followUp.id,
    identifier: followUp.identifier,
    url: `${access.origin.replace(/\/+$/, "")}${dashboardIssuePath(followUp.identifier)}`,
    itemId: item.id,
    filedBy: principal.userId,
    filedAt: at,
  });
  return reply(row, saved.created);
}

function reply(issue: ReviewFindingIssue, filed: boolean) {
  return { identifier: issue.identifier, url: issue.url, filed };
}

function* visibleItemSteps(q: Q, id: string, access: FindingIssueAccess) {
  const items: WorkItemRecord[] = yield* listWorkItemsSteps(q);
  const named = items.filter(
    (item) => item.linearIdentifier === id || item.key === id || item.id === id,
  );
  for (const item of named.reverse()) if (itemVisibleWith(item, access.sessionIds)) return item;
  return null;
}

function latestPreExisting(
  reviews: readonly StatusReview[],
  reviewId: string,
  location: string,
  explanation: string,
) {
  const review = reviews.find((entry) => entry.id === reviewId);
  for (const round of [...(review?.rounds ?? [])].reverse()) {
    const finding = round.findings.find(
      (entry) =>
        entry.preExisting && entry.location === location && entry.explanation === explanation,
    );
    if (finding) return { finding, headSha: round.headSha };
  }
  return null;
}
