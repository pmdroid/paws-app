import { LINEAR_PROVIDER } from "../core";
import {
  workspaceMemberUsable,
  auditWorkspaceAccessSteps,
  claimReviewFindingIssueSteps,
  getReviewFindingIssueSteps,
  getWorkItemRepositorySteps,
  ITEM_DEPENDENCY,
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
  itemVisibleWith,
} from "../db";
import { journalCaught } from "../journal";
import { saveFollowUpsSteps, workVisibleSteps } from "../follow-ups";
import type { FiledFindingIssue, FindingIssueRequest } from "../linear";
import { FINDING_ISSUE_PATH, type StatusReview } from "../dashboard";
import { validWorkspaceCsrf } from "../workspace";
import { findingIssueDescription, findingIssueTitle } from "./body";
import { dashboardIssuePath } from "../dashboard-links";

const MAX_TEXT = 100_000;

export const FINDING_ISSUE_FILERS =
  "Only an active member of this Paws workspace can file an issue from a finding.";

export type FileFindingIssue = (
  request: FindingIssueRequest,
  options?: { signal?: AbortSignal },
) => Promise<FiledFindingIssue>;

export type FindingIssueRouteOptions = {
  db: Db;
  /** Each review of a work item, as the issue page shows it. */
  reviews: (itemId: string) => Promise<StatusReview[]>;
  /** Linear's issue filer. Absent without a Linear connection. */
  file: FileFindingIssue | undefined;
  now?: () => number;
};

export type FindingIssueAccess = {
  principal: { workspaceId: string; userId: string };
  session: WorkspaceSession;
  /** The workspace origin: an unsafe request must come from it, and links back point to it. */
  origin: string;
  /** Sessions the signed-in person can see. */
  sessionIds: readonly string[];
};

/**
 * `POST /api/review-findings/issues` with `{ itemId, reviewId, location, explanation }`: file
 * the pre-existing finding as a Linear issue, or show the issue already filed for it. Any active
 * workspace member may file; the finding is read from the item's reviews, never from the body.
 */
export function createFindingIssueRoute(options: FindingIssueRouteOptions) {
  const now = options.now ?? Date.now;
  const filing = new Map<string, Promise<ReviewFindingIssue>>();
  return async function handleFindingIssueRequest(
    request: Request,
    access: FindingIssueAccess | undefined,
  ): Promise<Response | null> {
    if (new URL(request.url).pathname !== FINDING_ISSUE_PATH) return null;
    if (access === undefined) return Response.json({ error: "Sign in to Paws." }, { status: 401 });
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
      return Response.json({ error }, { status: 403 });
    };
    if (
      request.headers.get("origin") !== access.origin ||
      !validWorkspaceCsrf(request, access.session)
    )
      return refuse(FINDING_ISSUE_PATH, "A valid CSRF token is required.");
    const member = await store.run((q) =>
      workspaceMemberSteps(q, principal.workspaceId, principal.userId),
    );
    // A Linear guest never becomes an active member, so this covers "not a guest" too.
    if (!workspaceMemberUsable(member)) return refuse(FINDING_ISSUE_PATH, FINDING_ISSUE_FILERS);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const { itemId, reviewId, location, explanation } = body ?? {};
    if (
      typeof itemId !== "string" ||
      typeof reviewId !== "string" ||
      typeof location !== "string" ||
      typeof explanation !== "string" ||
      explanation.length > MAX_TEXT
    )
      return Response.json(
        { error: "Send the issue, the review, and the finding's location and text." },
        { status: 400 },
      );
    const item = await store.run((q) => visibleItemSteps(q, itemId, access));
    if (item === null) return Response.json({ error: "Issue not found." }, { status: 404 });
    const found = latestPreExisting(
      await options.reviews(item.id),
      reviewId,
      location,
      explanation,
    );
    if (found === null)
      return Response.json(
        { error: "That pre-existing finding is not on this issue. Refresh the issue." },
        { status: 409 },
      );
    const bound = await store.run((q) => getWorkItemRepositorySteps(q, item.id));
    if (bound === null)
      return Response.json(
        { error: "Paws does not know this issue's repository." },
        { status: 409 },
      );
    const repository = `${bound.owner}/${bound.repo}`;
    const key = reviewFindingKey({ repository, location, text: explanation });
    const place = reviewFindingPlace(location);
    if (key === null || place === null)
      return Response.json({ error: "The finding names no line." }, { status: 409 });
    const stored = await store.run((q) => getReviewFindingIssueSteps(q, key));
    if (stored) return Response.json(reply(stored, false));
    const description = findingIssueDescription({
      finding: found.finding,
      reviewId,
      headSha: found.headSha,
      repository,
      identifier: item.key,
      pageUrl: `${access.origin.replace(/\/+$/, "")}${dashboardIssuePath(item.key)}`,
    });
    const relatedIssueId = item.linearIssueId;
    if (relatedIssueId === null) {
      // Work with no Linear issue keeps the finding as follow-up work in Paws.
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
        return Response.json(reply(kept, true));
      } catch (error) {
        if (error instanceof ClaimedElsewhere)
          return Response.json(
            { error: "The improvement inbox already accepted this finding and files its issue." },
            { status: 409 },
          );
        if (error instanceof NotKept)
          return Response.json({ error: error.message }, { status: 409 });
        journalCaught(error, "finding-issues.keep", item.id);
        return Response.json({ error: "Paws did not keep the follow-up." }, { status: 500 });
      }
    }
    if (options.file === undefined)
      return Response.json({ error: "Linear is not connected." }, { status: 503 });
    let pending = filing.get(key);
    let filed = false;
    if (pending === undefined) {
      filed = true;
      const file = options.file;
      const claim = {
        key,
        finding: { repository, location, text: explanation },
        itemId: item.id,
        by: principal.userId,
        now: now(),
      };
      pending = (async () => {
        if (!(await store.run((q) => claimReviewFindingIssueSteps(q, claim))))
          throw new ClaimedElsewhere();
        const issue = await file(
          {
            key,
            relatedIssueId,
            title: findingIssueTitle(explanation),
            description,
          },
          { signal: request.signal },
        );
        const row = {
          key,
          repository,
          path: place.path,
          lines: place.lines,
          sourceKind: LINEAR_PROVIDER,
          sourceRef: issue.id,
          identifier: issue.identifier,
          url: issue.url,
          itemId: item.id,
          filedBy: principal.userId,
          filedAt: now(),
        };
        return store.run((q) => saveReviewFindingIssueSteps(q, row));
      })().finally(() => filing.delete(key));
      filing.set(key, pending);
    }
    try {
      return Response.json(reply(await pending, filed));
    } catch (error) {
      if (error instanceof ClaimedElsewhere)
        return Response.json(
          { error: "The improvement inbox already accepted this finding and files its issue." },
          { status: 409 },
        );
      journalCaught(error, "finding-issues.file", item.id);
      const message = error instanceof Error && error.message ? error.message : String(error);
      return Response.json({ error: `Linear did not file the issue: ${message}` }, { status: 502 });
    }
  };
}

class ClaimedElsewhere extends Error {}
class NotKept extends Error {}

type KeptFinding = {
  key: string;
  finding: { repository: string; location: string; text: string };
  place: { path: string; lines: string };
  title: string;
  description: string;
};

/**
 * Keep a finding on work with no Linear issue as a proposed follow-up work item, and record it
 * against the finding so the review shows it as filed. A refusal undoes the claim.
 */
function* keepFindingSteps(
  q: Q,
  item: WorkItemRecord,
  kept: KeptFinding,
  access: FindingIssueAccess,
  principal: FindingIssueAccess["principal"],
  at: number,
): Steps<ReviewFindingIssue> {
  const claim = {
    key: kept.key,
    finding: kept.finding,
    itemId: item.id,
    by: principal.userId,
    now: at,
  };
  if (!(yield* claimReviewFindingIssueSteps(q, claim))) throw new ClaimedElsewhere();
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
  return yield* saveReviewFindingIssueSteps(q, {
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
}

function reply(issue: ReviewFindingIssue, filed: boolean) {
  return { identifier: issue.identifier, url: issue.url, filed };
}

/** The newest visible work item with public id `id`. */
function* visibleItemSteps(q: Q, id: string, access: FindingIssueAccess) {
  const items: WorkItemRecord[] = yield* listWorkItemsSteps(q);
  const named = items.filter(
    (item) => item.linearIdentifier === id || item.key === id || item.id === id,
  );
  for (const item of named.reverse())
    if (itemVisibleWith(item, access.sessionIds) || (yield* workVisibleSteps(q, item, access)))
      return item;
  return null;
}

/** The latest round's copy of the pre-existing finding, and the commit that round reviewed. */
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
