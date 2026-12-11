import type { FiledSubIssue, PlanProjectFiled } from "../core";
import type { LinearIssueContext } from "./issue-context";
import type { LinearSessionSnapshot, LinearActivitySnapshot } from "./history";
import type {
  DependencyEdge,
  IssueAttachment,
  Elicitation,
  EpicSnapshot,
  ProgressUpdate,
  StatusUpdate,
  SessionUpdate,
  SessionReceipt,
  SessionOnIssue,
} from "./types";
import type { LinearRepositoryAdapter } from "./repositories";
import type { LinearProject, ProjectOverviewRead } from "./project-scope";
import type { IssuePullRequest } from "./issue-pulls";
import type { LinearMergeContext } from "./merge-context";
import type { SubIssueRequest } from "./sub-issues";
import type { PlanProjectRequest } from "./plan-project";
import type { BriefIssueRead } from "./brief-issue";
import type { LinearIssueClosed } from "./administration";
import type { FiledFindingIssue, FindingIssueRequest } from "./finding-issues";
import type { FiledSlackIssue, SlackIssueRequest, SlackIssueTeam } from "./slack-issues";
import type { createLinearAgentIssueMethods } from "./agent-issues";

export type TrackerRequestOptions = {
  signal?: AbortSignal;
  reconcile?: boolean;
  webhookIssue?: { identifier: string; title: string; description?: string | null };
  isCurrent?: () => Promise<boolean>;
};

/**
 * Tracker port. Linear is the first implementation; later trackers use the same methods.
 * `onAnswer` is inbound (the webhook), not a call on this interface.
 */
export interface TrackerAdapter extends Partial<ReturnType<typeof createLinearAgentIssueMethods>> {
  readBriefIssue?(
    identifier: string,
    options?: TrackerRequestOptions,
  ): Promise<BriefIssueRead | null>;
  readIssueClosures?(
    ids: readonly string[],
    options?: TrackerRequestOptions,
  ): Promise<LinearIssueClosed[]>;
  listIssuePullRequests?(id: string, options?: TrackerRequestOptions): Promise<IssuePullRequest[]>;
  getIssueContext?(id: string, options?: TrackerRequestOptions): Promise<LinearIssueContext>;
  deleteIssueAttachment?(id: string, options?: TrackerRequestOptions): Promise<void>;
  createIssueAttachment?(input: IssueAttachment, options?: TrackerRequestOptions): Promise<void>;
  getSession?(id: string, options?: TrackerRequestOptions): Promise<LinearSessionSnapshot>;
  listSessionActivities?(
    id: string,
    options?: TrackerRequestOptions,
  ): Promise<readonly LinearActivitySnapshot[]>;
  issueRepositorySuggestions?: LinearRepositoryAdapter["issueRepositorySuggestions"];
  issueRepositoryHints?: LinearRepositoryAdapter["issueRepositoryHints"];
  projectOverview?(issueId: string, options?: TrackerRequestOptions): Promise<ProjectOverviewRead>;
  projectTeams?(projectId: string, options?: TrackerRequestOptions): Promise<LinearProject | null>;
  addRepositoryLabel?: LinearRepositoryAdapter["addRepositoryLabel"];
  /**
   * File approved drafts under the parent with `blocks` relations and the repository label.
   * Idempotent per `key`; returns the filed issues in draft order.
   */
  createSubIssues?(
    request: SubIssueRequest,
    options?: TrackerRequestOptions,
  ): Promise<FiledSubIssue[]>;
  createPlanProject?(
    request: PlanProjectRequest,
    options?: TrackerRequestOptions,
  ): Promise<PlanProjectFiled>;
  /** Delegate the issue to Paws unless it already has a delegate. */
  delegatePlanIssue?(issueId: string, options?: TrackerRequestOptions): Promise<void>;
  /**
   * File an issue from a pre-existing review finding next to the related issue, in Triage and
   * not delegated. Idempotent per `key`.
   */
  fileFindingIssue?(
    request: FindingIssueRequest,
    options?: TrackerRequestOptions,
  ): Promise<FiledFindingIssue>;
  slackIssueTeam?(key: string, options?: TrackerRequestOptions): Promise<SlackIssueTeam | null>;
  fileSlackIssue?(
    request: SlackIssueRequest,
    options?: TrackerRequestOptions,
  ): Promise<FiledSlackIssue>;
  /** The issue's project and labels, matched by Settings → Merging when a task starts. */
  issueMergeContext?(id: string, options?: TrackerRequestOptions): Promise<LinearMergeContext>;
  supportsActivityReconciliation?: true;
  loadEpic(linearIssueId: string): Promise<EpicSnapshot>;
  listDeps(linearIssueId: string): Promise<readonly DependencyEdge[]>;
  listBlockers?(linearIssueIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>>;
  createIssueComment?(
    input: { id: string; issueId: string; body: string },
    options?: TrackerRequestOptions,
  ): Promise<void>;
  postProgress(update: ProgressUpdate, options?: TrackerRequestOptions): Promise<void>;
  postProgressWithSession?(
    update: ProgressUpdate,
    session: SessionUpdate,
    options?: TrackerRequestOptions,
  ): Promise<void>;
  askQuestion(question: Elicitation, options?: TrackerRequestOptions): Promise<void>;
  updateSession?(update: SessionUpdate, options?: TrackerRequestOptions): Promise<SessionReceipt>;
  createSessionOnIssue?(
    input: SessionOnIssue,
    options?: TrackerRequestOptions,
  ): Promise<SessionReceipt>;
  setStatus(update: StatusUpdate, options?: TrackerRequestOptions): Promise<void>;
}
