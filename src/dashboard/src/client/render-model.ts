import type {
  EvidenceListResponse,
  EvidenceMetadataResponse,
  IssueDetailResponse,
  IssueListResponse,
  MergeQueueResponse,
  OverviewResponse,
  QuestionDetailResponse,
  NeedsInputResponse,
  QuestionListResponse,
  SetupResponse,
} from "../contract";
import type { CloseoutView } from "./closeout";
import type { MediaInfo } from "./evidence";
import type { LaneFilter } from "./merge-queue";
import { esc } from "./format";
import { PAGES } from "./navigation";
import { routeResource, type Route } from "./route";

export interface RenderModel {
  route: Route;
  phase: "loading" | "ready" | "error";
  overview?: OverviewResponse | null;
  setup?: SetupResponse | null;
  overviewSelection?: string;
  mergeQueue?: MergeQueueResponse | null;
  mergeLanes?: { filter: LaneFilter; userId: string | null; query?: string };
  issues?: IssueListResponse | null;
  issue?: IssueDetailResponse | null;
  questions?: QuestionListResponse | null;
  /** The waits on work the reader started, shown first on the Questions page. */
  needsInput?: NeedsInputResponse | null;
  question?: QuestionDetailResponse | null;
  missingQuestion?: string | null;
  evidenceList?: EvidenceListResponse | null;
  evidence?: EvidenceMetadataResponse | null;
  missingEvidence?: string | null;
  error: string | null;
  engineUrl: string | null;
  closeout?: CloseoutView;
  issueViewMode?: "simple" | "detailed";
  /** The issue page shows its full transcript mode: no intro, stage strip or rail. */
  issueFullTranscript?: boolean;
  mediaInfo?: ReadonlyMap<string, MediaInfo>;
}

export interface Rendered {
  top: string;
  banner: string;
  content: string;
  title: string;
}

/** The issue page has its detail; the issue list is not read for it. */
export function openDetail(model: Pick<RenderModel, "route" | "issue">): boolean {
  return (
    model.route.view === "issues" &&
    model.route.id !== null &&
    model.issue?.issue.id === model.route.id
  );
}

export function renderBanner(model: RenderModel): string {
  const resource = routeResource(model.route);
  if (model.phase === "error") {
    const kept =
      resource === "overview"
        ? model.overview
        : resource === "mergeQueue"
          ? model.mergeQueue
          : resource === "questions"
            ? model.questions
            : resource === "question"
              ? model.question
              : resource === "evidenceGallery"
                ? model.evidenceList
                : resource === "evidence"
                  ? model.evidence
                  : resource === "issues"
                    ? model.issues
                    : resource === "issue" && openDetail(model);
    return `<div class="err-bar" role="status"><span class="n">Offline</span><span>${esc(model.error ?? "Could not load status")}.${kept ? " Showing the last loaded page." : ""}</span></div>`;
  }
  return "";
}

export function renderPending(model: RenderModel): string {
  if (model.phase === "error") {
    return `${pageHeading(model.route.view)}<div class="empty"><div>Status unavailable</div>${esc(model.error ?? "The engine did not return this page.")}<div><button class="btn primary" type="button" data-action="refresh">Retry</button></div></div>`;
  }
  return `${pageHeading(model.route.view)}<div class="empty" role="status">Loading status…</div>`;
}

export function pageHeading(view: Route["view"]): string {
  return `<h1 class="sr-only">${PAGES[view].title}</h1>`;
}
