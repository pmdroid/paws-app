import { ContractBodyError, readBody, send } from "../../../http-contract";
import { dashboardContracts as routes } from "../../http-contracts";
import {
  workspaceMemberUsable,
  auditWorkspaceAccessSteps,
  findingHasGroupAction,
  hiddenFindingLinksSteps,
  getReviewFindingSteps,
  listReviewFindingsSteps,
  oldFindingsClosedSteps,
  reviewFindingItemsSteps,
  setReviewFindingStatusSteps,
  removeFindingFromOpenGroups,
  workspaceMemberSteps,
  type Db,
  type Q,
  type ReviewFindingItem,
  type ReviewFindingRecord,
  type Steps,
  itemVisibleWith,
} from "../../../db";
import { journalCaught } from "../journal";
import {
  FINDING_SEVERITIES,
  FINDINGS_API_PATH,
  FINDINGS_LIMIT,
  parseFindingQuery,
  type FindingAction,
  type FindingSeverity,
  type FindingsResponse,
  type FindingView,
} from "../findings";

export type FindingsOptions = {
  store: Db;
  principal?: { workspaceId: string; userId: string };
  sessionIds?: readonly string[];
  now?: () => number;
};

export async function handleFindingsRequest(
  request: Request,
  options: FindingsOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== FINDINGS_API_PATH) return null;
  if (request.method === "GET") return send(routes.findings, 200, await list(options, url));
  if (request.method === "POST") return change(request, options);
  return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
}

async function list(options: FindingsOptions, url: URL): Promise<FindingsResponse> {
  const filter = parseFindingQuery(url.searchParams);
  const pathPrefix = filter.path.replace(/^(\.\/|\/)+/, "");
  const every = await options.store.run(function* (q) {
    return yield* visibleSteps(q, options, yield* listReviewFindingsSteps(q));
  });
  const rows = every.filter(
    ({ row }) =>
      (!filter.repository || row.repository === filter.repository) &&
      (!filter.review || row.review === filter.review) &&
      (filter.status === "all" || row.status === filter.status) &&
      row.path.startsWith(pathPrefix),
  );
  const counts = Object.fromEntries(FINDING_SEVERITIES.map((severity) => [severity, 0])) as Record<
    FindingSeverity,
    number
  >;
  for (const { row } of rows) counts[row.severity]++;
  const matching = rows.filter(({ row }) => !filter.severity || row.severity === filter.severity);
  return {
    findings: matching.slice(0, FINDINGS_LIMIT).map(({ row, items }) => findingView(row, items)),
    total: matching.length,
    counts,
    repositories: [...new Set(every.map(({ row }) => row.repository))].sort(),
    reviews: [...new Set(every.map(({ row }) => row.review))].sort(),
  };
}

function* visibleSteps(
  q: Q,
  options: FindingsOptions,
  rows: ReviewFindingRecord[],
): Steps<{ row: ReviewFindingRecord; items: ReviewFindingItem[] }[]> {
  const items = yield* reviewFindingItemsSteps(
    q,
    rows.map((row) => row.id),
  );
  const keys = options.sessionIds;
  const hidden = yield* hiddenFindingLinksSteps(
    q,
    rows.map((row) => row.filedIssue),
    keys,
  );
  return rows.flatMap((row) => {
    const open = (items.get(row.id) ?? []).filter(
      (item) =>
        keys === undefined ||
        itemVisibleWith({ id: item.itemId, sessionKey: item.sessionKey }, keys),
    );
    if (!open.length) return [];
    const shown = row.filedIssue && hidden.has(row.filedIssue) ? { ...row, filedIssue: null } : row;
    return [{ row: shown, items: open }];
  });
}

async function change(request: Request, options: FindingsOptions): Promise<Response> {
  const { principal } = options;
  if (principal === undefined)
    return send(routes.changeFinding, 401, { error: "Sign in to Paws." });
  const store = options.store;
  const member = await store.run((q) =>
    workspaceMemberSteps(q, principal.workspaceId, principal.userId),
  );
  if (!workspaceMemberUsable(member))
    return send(routes.changeFinding, 403, { error: "Your membership can't change findings." });
  let action: FindingAction;
  try {
    const headers = new Headers(request.headers);
    headers.set("content-type", "application/json");
    action = await readBody(routes.changeFinding, new Request(request, { headers }), 16 * 1024);
  } catch (caughtError) {
    if (caughtError instanceof ContractBodyError && caughtError.issues[0])
      return send(routes.changeFinding, 400, { error: caughtError.issues[0].message });
    journalCaught(caughtError, "findings.change.json", null);
    return send(routes.changeFinding, 400, { error: "Send the change as JSON." });
  }
  const shown = await store.run(function* (q) {
    const row = yield* getReviewFindingSteps(q, action.id);
    return yield* visibleSteps(q, options, row === null ? [] : [row]);
  });
  if (shown.length === 0) return send(routes.changeFinding, 404, { error: "Finding not found." });
  if (await findingHasGroupAction(store, principal.workspaceId, action.id))
    return send(routes.changeFinding, 409, {
      error: "This finding has a group action in progress. Finish that action first.",
    });
  const now = (options.now ?? Date.now)();
  const by = member.name || member.email || principal.userId;
  const changed = await store.transaction(function* (q) {
    if (yield* oldFindingsClosedSteps(q)) return null;
    return yield* setReviewFindingStatusSteps(
      q,
      action.action === "dismiss"
        ? { id: action.id, status: "dismissed", reason: action.reason, by, now }
        : { id: action.id, status: "open", by, now },
    );
  });
  if (changed === null)
    return send(routes.changeFinding, 409, {
      error:
        action.action === "dismiss"
          ? "Only an open finding can be dismissed. Refresh the page."
          : "Only a dismissed finding can be reopened. Refresh the page.",
    });
  await removeFindingFromOpenGroups(store, principal.workspaceId, action.id);
  await store.run((q) =>
    auditWorkspaceAccessSteps(q, {
      workspaceId: principal.workspaceId,
      userId: principal.userId,
      action: `finding.${action.action}`,
      subject: String(action.id),
      now,
    }),
  );
  return send(routes.changeFinding, 200, { finding: findingView(changed, shown[0]!.items) });
}

export function findingView(
  row: ReviewFindingRecord,
  items: readonly ReviewFindingItem[],
): FindingView {
  return {
    id: row.id,
    repository: row.repository,
    path: row.path,
    lines: row.lines,
    severity: row.severity,
    review: row.review,
    text: row.text,
    bugClass: row.bugClass,
    why: row.why,
    firstSeenAt: new Date(row.first.at).toISOString(),
    lastSeenAt: new Date(row.last.at).toISOString(),
    itemCount: row.itemCount,
    items: items.map((item) => ({ id: item.identifier || item.itemId, title: item.title })),
    status: row.status,
    statusBy: row.statusBy,
    statusAt: row.statusAt === null ? null : new Date(row.statusAt).toISOString(),
    statusReason: row.statusReason,
    filedIssue: row.filedIssue,
  };
}
