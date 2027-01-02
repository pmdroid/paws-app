import type {
  ApprovalDetailResponse,
  ApprovalListResponse,
  EvidenceListResponse,
  EvidenceMetadataResponse,
  IssueDetailResponse,
  IssueListResponse,
  MergeQueueResponse,
  OverviewResponse,
  SetupResponse,
} from "../contract";
import type { CloseoutView } from "./closeout";
import type { IssueTab } from "./issue-layout";
import type { MediaInfo } from "./evidence";
import type { MergeLanes } from "./merge-queue";
import { PAGES } from "./navigation";
import { errorBanner } from "./page-states";
import { routeResource, type Route } from "./route";

export interface RenderModel {
  backlog?: string;
  showCancelled?: boolean;
  route: Route;
  phase: "loading" | "ready" | "error";
  overview?: OverviewResponse | null;
  setup?: SetupResponse | null;
  overviewSelection?: string;
  mergeQueue?: MergeQueueResponse | null;
  mergeLanes?: MergeLanes;
  issues?: IssueListResponse | null;
  issue?: IssueDetailResponse | null;
  evidenceList?: EvidenceListResponse | null;
  evidence?: EvidenceMetadataResponse | null;
  missingEvidence?: string | null;
  approvals?: ApprovalListResponse | null;
  approval?: ApprovalDetailResponse | null;
  missingApproval?: string | null;
  error: string | null;
  engineUrl: string | null;
  closeout?: CloseoutView;
  issueViewMode?: "simple" | "detailed";
  issueTab?: IssueTab;
  issueRailDefault?: boolean;
  issueToolbar?: (actions: string) => void;
  mediaInfo?: ReadonlyMap<string, MediaInfo>;
}

export interface Rendered {
  top: string;
  banner: string;
  content: string;
  title: string;
}

export function openDetail(model: Pick<RenderModel, "route" | "issue">): boolean {
  return (
    model.route.view === "issues" &&
    model.route.id !== null &&
    model.issue?.issue.id === model.route.id
  );
}

const RETRY = 'data-action="refresh"';

export function renderBanner(model: RenderModel): string {
  const resource = routeResource(model.route);
  if (model.phase === "error") {
    const kept =
      resource === "overview"
        ? model.overview
        : resource === "mergeQueue"
          ? model.mergeQueue
          : resource === "evidenceGallery"
            ? model.evidenceList
            : resource === "evidence"
              ? model.evidence
              : resource === "approvals"
                ? model.approvals
                : resource === "approval"
                  ? model.approval
                  : resource === "issues"
                    ? model.issues
                    : resource === "issue" && openDetail(model);
    if (!kept && resource !== null) return "";
    return errorBanner(
      kept ? `${PAGES[model.route.view].title} did not refresh.` : "This page did not load.",
      `${model.error ?? "Paws could not be reached"}.${kept ? " Showing the last loaded page." : ""}`,
      RETRY,
    );
  }
  return "";
}

export function renderPending(model: RenderModel): string {
  if (model.phase === "error") {
    return `${pageHeading(model.route.view)}${errorBanner(`${PAGES[model.route.view].title} did not load.`, `${model.error ?? "Paws could not be reached"}.`, RETRY)}`;
  }
  return `${pageHeading(model.route.view)}<div class="empty" role="status">Loading status…</div>`;
}

export function pageHeading(view: Route["view"]): string {
  return `<h1 class="sr-only">${PAGES[view].title}</h1>`;
}
