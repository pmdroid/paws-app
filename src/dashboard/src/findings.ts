export const FINDINGS_API_PATH = "/api/findings";

export const FINDING_SEVERITIES = ["P0", "P1", "P2", "P3"] as const;
export const FINDING_STATUSES = ["open", "filed", "dismissed", "gone"] as const;

export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export type FindingFilter = {
  repository: string;
  severity: FindingSeverity | "";
  review: string;
  status: FindingStatus | "all";
  path: string;
};

export const DEFAULT_FINDING_FILTER: FindingFilter = {
  repository: "",
  severity: "",
  review: "",
  status: "open",
  path: "",
};

export type FindingView = {
  id: number;
  repository: string;
  path: string;
  lines: string;
  severity: FindingSeverity;
  review: string;
  text: string;
  bugClass: string;
  why: "pre-existing" | "below failOn" | "meets failOn";
  firstSeenAt: string;
  lastSeenAt: string;
  itemCount: number;
  items: { id: string; title: string }[];
  status: FindingStatus;
  statusBy: string | null;
  statusAt: string | null;
  statusReason: string | null;
  filedIssue: string | null;
};

export type FindingsResponse = {
  findings: FindingView[];
  total: number;
  counts: Record<FindingSeverity, number>;
  repositories: string[];
  reviews: string[];
};

export const FINDINGS_LIMIT = 500;
export const DISMISS_REASON_LIMIT = 500;

export type FindingAction =
  | { id: number; action: "dismiss"; reason: string }
  | { id: number; action: "reopen" };

export function findingQuery(filter: FindingFilter): string {
  const params = new URLSearchParams();
  if (filter.repository) params.set("repository", filter.repository);
  if (filter.severity) params.set("severity", filter.severity);
  if (filter.review) params.set("review", filter.review);
  if (filter.status !== DEFAULT_FINDING_FILTER.status) params.set("status", filter.status);
  if (filter.path) params.set("path", filter.path);
  const query = params.toString();
  return query ? `?${query}` : "";
}

export function parseFindingQuery(search: string | URLSearchParams): FindingFilter {
  const params = typeof search === "string" ? new URLSearchParams(search) : search;
  const severity = params.get("severity") ?? "";
  const status = params.get("status") ?? DEFAULT_FINDING_FILTER.status;
  return {
    repository: params.get("repository")?.trim() ?? "",
    severity: (FINDING_SEVERITIES as readonly string[]).includes(severity)
      ? (severity as FindingSeverity)
      : "",
    review: params.get("review")?.trim() ?? "",
    status:
      status === "all" || (FINDING_STATUSES as readonly string[]).includes(status)
        ? (status as FindingFilter["status"])
        : DEFAULT_FINDING_FILTER.status,
    path: params.get("path")?.trim() ?? "",
  };
}
