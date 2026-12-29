import type { BriefIssueRead } from "./brief-issue";
import type { LinearMergeContext } from "./merge-context";
import type { TrackerRequestOptions } from "./adapter";
import type { LinearIssueClosed } from "./administration";
import type { IssuePullRequest } from "./issue-pulls";
import type { LinearIssueContext } from "./issue-context";
import type {
  RepositorySuggestion,
  RepositoryHints,
  DependencyEdge,
  EpicSnapshot,
  SubIssue,
  ProgressUpdate,
  SessionUpdate,
} from "../../../../src/plugins/api";
import { projectOverviewText } from "./project-scope";
import type { LinearProject, ProjectOverview, ProjectOverviewRead } from "./project-scope";
import type { LinearSessionAdapter } from "./sessions";
import { createFakeAgentIssues, type FakeAgentIssues } from "./fake-agent-issues";
import { activityInput, elicitationInput, validateSessionUpdate, validateUrls } from "./sessions";
import {
  authorizedRepositorySuggestions,
  repositoryCandidates,
  type LinearRepositoryAdapter,
  type RepositorySuggestionsInput,
  NO_REPOSITORY_HINTS,
} from "./repositories";
import type {
  IssueAttachment,
  SessionElicitation,
  SessionOnComment,
  SessionOnIssue,
  StatusUpdate,
} from "./types";

export type FakeTracker = LinearSessionAdapter &
  LinearRepositoryAdapter &
  FakeAgentIssues & {
    attachments: IssueAttachment[];
    issueClosures: Map<string, LinearIssueClosed>;
    issueClosureReads: (readonly string[])[];
    issueClosureFailures: Error[];
    readIssueClosures(
      ids: readonly string[],
      options?: TrackerRequestOptions,
    ): Promise<LinearIssueClosed[]>;
    issuePullRequests: Map<string, IssuePullRequest[]>;
    issuePullRequestReads: string[];
    issueContexts: Map<string, LinearIssueContext>;
    repositorySuggestionRequests: RepositorySuggestionsInput[];
    repositorySuggestions: Map<string, readonly RepositorySuggestion[]>;
    repositoryHints: Map<string, RepositoryHints>;
    projectOverviews: Map<string, ProjectOverview>;
    projects: Map<string, LinearProject>;
    projectOverview(issueId: string, options?: TrackerRequestOptions): Promise<ProjectOverviewRead>;
    projectTeamsById: Map<string, LinearProject>;
    projectTeamsReads: string[];
    projectTeamsFailures: Error[];
    projectTeams(projectId: string, options?: TrackerRequestOptions): Promise<LinearProject | null>;
    repositoryLabels: { issueId: string; repository: string }[];
    mergeContexts: Map<string, LinearMergeContext>;
    issueMergeContext(id: string, options?: TrackerRequestOptions): Promise<LinearMergeContext>;
    epics: Map<string, EpicSnapshot>;
    briefParents: Map<string, string>;
    briefCreators: Map<string, string>;
    briefReads: string[];
    readBriefIssue(
      identifier: string,
      options?: TrackerRequestOptions,
    ): Promise<BriefIssueRead | null>;
    deps: Map<string, readonly DependencyEdge[]>;
    blockerReads: string[][];
    blockerFailures: Error[];
    progress: ProgressUpdate[];
    issueComments: Map<string, { id: string; issueId: string; body: string }>;
    questions: SessionElicitation[];
    elicitationInputs: Record<string, unknown>[];
    statuses: StatusUpdate[];
    issueStateTypes: Map<string, string>;
    sessionUpdates: SessionUpdate[];
    issueSessions: SessionOnIssue[];
    commentSessions: SessionOnComment[];
  };

export function createFakeTracker(epics: readonly EpicSnapshot[] = []): FakeTracker {
  const attachments: IssueAttachment[] = [];
  const issuePullRequestReads: string[] = [];
  const issueClosures = new Map<string, LinearIssueClosed>();
  const issueClosureReads: (readonly string[])[] = [];
  const issueClosureFailures: Error[] = [];
  const issuePullRequests = new Map<string, IssuePullRequest[]>();
  const issueContexts = new Map<string, LinearIssueContext>();
  const byId = new Map(epics.map((epic) => [epic.linearIssueId, epic]));
  const briefParents = new Map<string, string>();
  const briefReads: string[] = [];
  const deps = new Map<string, readonly DependencyEdge[]>();
  const blockerReads: string[][] = [];
  const blockerFailures: Error[] = [];
  const progress: ProgressUpdate[] = [];
  const questions: SessionElicitation[] = [];
  const elicitationInputs: Record<string, unknown>[] = [];
  const statuses: StatusUpdate[] = [];
  const issueStateTypes = new Map<string, string>();
  const sessionUpdates: SessionUpdate[] = [];
  const issueSessions: SessionOnIssue[] = [];
  const commentSessions: SessionOnComment[] = [];
  const repositorySuggestionRequests: RepositorySuggestionsInput[] = [];
  const repositorySuggestions = new Map<string, readonly RepositorySuggestion[]>();
  const repositoryHints = new Map<string, RepositoryHints>();
  const projectOverviews = new Map<string, ProjectOverview>();
  const projects = new Map<string, LinearProject>();
  const projectTeamsById = new Map<string, LinearProject>();
  const projectTeamsReads: string[] = [];
  const projectTeamsFailures: Error[] = [];
  const repositoryLabels: { issueId: string; repository: string }[] = [];
  const mergeContexts = new Map<string, LinearMergeContext>();
  async function createActivity(update: ProgressUpdate, options?: TrackerRequestOptions) {
    options?.signal?.throwIfAborted();
    activityInput(update);
    const existing =
      options?.reconcile && update.id ? progress.find(({ id }) => id === update.id) : undefined;
    if (existing) {
      if (existing.body !== update.body)
        throw new Error("The existing Linear activity does not match this delivery");
      return { id: update.id! };
    }
    progress.push(update);
    return { id: update.id ?? crypto.randomUUID() };
  }
  async function createElicitation(question: SessionElicitation, options?: TrackerRequestOptions) {
    options?.signal?.throwIfAborted();
    elicitationInputs.push(elicitationInput(question));
    questions.push(question);
    return { id: question.id ?? crypto.randomUUID() };
  }
  return {
    ...createFakeAgentIssues(),
    issuePullRequests,
    issuePullRequestReads,
    async listIssuePullRequests(id, options) {
      options?.signal?.throwIfAborted();
      issuePullRequestReads.push(id);
      return issuePullRequests.get(id) ?? [];
    },
    supportsActivityReconciliation: true,
    issueContexts,
    async getIssueContext(id, options) {
      options?.signal?.throwIfAborted();
      const context = issueContexts.get(id);
      if (!context) throw new Error("Missing fake Linear issue context");
      return context;
    },
    attachments,
    issueClosures,
    issueClosureReads,
    issueClosureFailures,
    async existingIssueIds(ids, options) {
      options?.signal?.throwIfAborted();
      const children = [...byId.values()].flatMap((item) =>
        item.subIssues.map((sub) => sub.linearIssueId),
      );
      return new Map(
        ids
          .filter((id) => byId.has(id) || children.includes(id) || issueClosures.has(id))
          .map((id) => [id, { completed: issueClosures.get(id)?.stateType === "completed" }]),
      );
    },
    async readIssueClosures(ids, options) {
      options?.signal?.throwIfAborted();
      issueClosureReads.push([...ids]);
      const failure = issueClosureFailures.shift();
      if (failure) throw failure;
      return ids.flatMap((id) => {
        const closed = issueClosures.get(id);
        return closed ? [closed] : [];
      });
    },
    async deleteIssueAttachment(id, options) {
      options?.signal?.throwIfAborted();
      const index = attachments.findIndex((attachment) => attachment.id === id);
      if (index >= 0) attachments.splice(index, 1);
    },
    async createIssueAttachment(input, options) {
      options?.signal?.throwIfAborted();
      const existing = attachments.findIndex(
        (row) => row.id === input.id || (row.issueId === input.issueId && row.url === input.url),
      );
      if (existing < 0) attachments.push(input);
      else attachments[existing] = input;
    },
    epics: byId,
    briefParents,
    briefCreators: new Map<string, string>(),
    briefReads,
    async readBriefIssue(identifier, options) {
      options?.signal?.throwIfAborted();
      briefReads.push(identifier);
      const found = findBriefIssue(byId, identifier);
      if (found === undefined) return null;
      const parentId = briefParents.get(found.linearIssueId);
      const parent = parentId === undefined ? undefined : findBriefIssue(byId, parentId);
      const overview = projectOverviews.get(found.linearIssueId);
      return {
        creatorId: this.briefCreators.get(found.linearIssueId) ?? null,
        issue: briefIssueFromSnapshot(found),
        parent: parent === undefined ? null : briefIssueFromSnapshot(parent),
        projectOverview: projectOverviewText(overview),
      };
    },
    deps,
    blockerReads,
    blockerFailures,
    progress,
    issueComments: new Map(),
    questions,
    elicitationInputs,
    statuses,
    issueStateTypes,
    sessionUpdates,
    issueSessions,
    commentSessions,
    repositorySuggestionRequests,
    repositorySuggestions,
    repositoryHints,
    repositoryLabels,
    mergeContexts,
    async issueMergeContext(issueId, options) {
      options?.signal?.throwIfAborted();
      return structuredClone({
        projectId: null,
        labels: [],
        overview: projectOverviews.get(issueId) ?? null,
        project: projects.get(issueId) ?? null,
        ...mergeContexts.get(issueId),
      });
    },
    projectOverviews,
    projects,
    async projectOverview(issueId, options) {
      options?.signal?.throwIfAborted();
      return structuredClone({
        overview: projectOverviews.get(issueId) ?? null,
        project: projects.get(issueId) ?? null,
      });
    },
    projectTeamsById,
    projectTeamsReads,
    projectTeamsFailures,
    async projectTeams(projectId, options) {
      options?.signal?.throwIfAborted();
      projectTeamsReads.push(projectId);
      const failure = projectTeamsFailures.shift();
      if (failure) throw failure;
      return structuredClone(projectTeamsById.get(projectId) ?? null);
    },
    async addRepositoryLabel(input, options) {
      options?.signal?.throwIfAborted();
      repositoryLabels.push({ ...input });
    },
    async issueRepositoryHints(issueId, options) {
      options?.signal?.throwIfAborted();
      return repositoryHints.get(issueId) ?? NO_REPOSITORY_HINTS;
    },
    async issueRepositorySuggestions(input, options) {
      options?.signal?.throwIfAborted();
      const candidates = repositoryCandidates(input);
      if (candidates.length === 0) return [];
      repositorySuggestionRequests.push(structuredClone(input));
      return authorizedRepositorySuggestions(
        candidates,
        repositorySuggestions.get(input.issueId) ?? [],
      );
    },
    createActivity,
    createElicitation,
    async updateSession(update, options) {
      options?.signal?.throwIfAborted();
      validateSessionUpdate(update);
      sessionUpdates.push(update);
      return { id: update.sessionId };
    },
    async createSessionOnIssue(input, options) {
      options?.signal?.throwIfAborted();
      validateUrls(input.externalUrls);
      issueSessions.push(input);
      return { id: crypto.randomUUID() };
    },
    async createSessionOnComment(input, options) {
      options?.signal?.throwIfAborted();
      validateUrls(input.externalUrls);
      commentSessions.push(input);
      return { id: crypto.randomUUID() };
    },
    async loadEpic(linearIssueId) {
      const epic = byId.get(linearIssueId);
      if (epic === undefined) throw new Error(`unknown epic ${linearIssueId}`);
      return epic;
    },
    async listDeps(linearIssueId) {
      return deps.get(linearIssueId) ?? [];
    },
    async listBlockers(linearIssueIds) {
      blockerReads.push([...linearIssueIds]);
      const failure = blockerFailures.shift();
      if (failure) throw failure;
      return new Map(
        linearIssueIds.map((id) => [
          id,
          (deps.get(id) ?? [])
            .filter((edge) => edge.blockedLinearIssueId === id)
            .map((edge) => edge.blockerLinearIssueId),
        ]),
      );
    },
    async createIssueComment(input, options) {
      options?.signal?.throwIfAborted();
      this.issueComments.set(input.id, input);
    },
    async postProgress(update, options) {
      await createActivity(update, options);
    },
    async askQuestion(question, options) {
      await createElicitation(question, options);
    },
    async setStatus(update, options) {
      options?.signal?.throwIfAborted();
      const current = issueStateTypes.get(update.linearIssueId) ?? "started";
      if (update.stateType === "canceled" && current !== "started") return;
      issueStateTypes.set(update.linearIssueId, update.stateType);
      statuses.push(update);
    },
  };
}

function findBriefIssue(
  epics: Map<string, EpicSnapshot>,
  idOrIdentifier: string,
): EpicSnapshot | SubIssue | undefined {
  for (const epic of epics.values()) {
    if (epic.linearIssueId === idOrIdentifier || epic.identifier === idOrIdentifier) return epic;
    const child = epic.subIssues.find(
      (issue) => issue.linearIssueId === idOrIdentifier || issue.identifier === idOrIdentifier,
    );
    if (child) return child;
  }
  return undefined;
}

function briefIssueFromSnapshot(issue: EpicSnapshot | SubIssue): BriefIssueRead["issue"] {
  return {
    source: "linear",
    issueId: issue.linearIssueId,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description ?? null,
    acceptanceCriteria: issue.acceptanceCriteria ?? null,
  };
}
