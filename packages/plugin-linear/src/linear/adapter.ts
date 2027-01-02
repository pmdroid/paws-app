import type {
  DependencyEdge,
  EpicSnapshot,
  ProgressUpdate,
  SessionUpdate,
} from "../../../../src/plugins/api";
import type { LinearIssueContext } from "./issue-context";
import type { LinearSessionSnapshot, LinearActivitySnapshot } from "./history";
import type {
  IssueAttachment,
  Elicitation,
  StatusUpdate,
  SessionReceipt,
  SessionOnIssue,
} from "./types";
import type { LinearRepositoryAdapter } from "./repositories";
import type { LinearProject, ProjectOverviewRead } from "./project-scope";
import type { IssuePullRequest } from "./issue-pulls";
import type { LinearMergeContext } from "./merge-context";
import type { BriefIssueRead } from "./brief-issue";
import type { LinearIssueClosed } from "./administration";
import type { createLinearAgentIssueMethods } from "./agent-issues";
import type { createLinearNewIssueMethods } from "./new-issue";

export type LinearDependencyEdge = DependencyEdge & { blockerIdentifier?: string };

export type TrackerRequestOptions = {
  signal?: AbortSignal;
  reconcile?: boolean;
  isCurrent?: () => Promise<boolean>;
};

export interface TrackerAdapter extends Partial<
  ReturnType<typeof createLinearAgentIssueMethods> & ReturnType<typeof createLinearNewIssueMethods>
> {
  readBriefIssue?(
    identifier: string,
    options?: TrackerRequestOptions,
  ): Promise<BriefIssueRead | null>;
  existingIssueIds?(
    ids: readonly string[],
    options?: TrackerRequestOptions,
  ): Promise<ReadonlyMap<string, { completed: boolean }>>;
  readIssueClosures?(
    ids: readonly string[],
    options?: TrackerRequestOptions,
  ): Promise<LinearIssueClosed[]>;
  listIssuePullRequests?(id: string, options?: TrackerRequestOptions): Promise<IssuePullRequest[]>;
  getIssueContext?(id: string, options?: TrackerRequestOptions): Promise<LinearIssueContext>;
  deleteIssueAttachment?(id: string, options?: TrackerRequestOptions): Promise<void>;
  createIssueAttachment?(input: IssueAttachment, options?: TrackerRequestOptions): Promise<string>;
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
  issueMergeContext?(id: string, options?: TrackerRequestOptions): Promise<LinearMergeContext>;
  supportsActivityReconciliation?: true;
  loadEpic(linearIssueId: string): Promise<EpicSnapshot>;
  listDeps(linearIssueId: string): Promise<readonly LinearDependencyEdge[]>;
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
