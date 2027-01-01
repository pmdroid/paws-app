import type { IssueDetailResponse, IssueListResponse } from "../dashboard";
import type { RuntimeReadScope } from "./contract";

type StatusItem = IssueDetailResponse["issue"];
type IssueListItem = IssueListResponse["issues"][number];

/* Invariant: One work item as the dashboard already reads it: the list fields plus whatever of the full item the reader has. Requests from outside see a projection of these; they never read another state machine. */
export type WorkFacts = IssueListItem & Partial<Omit<StatusItem, keyof IssueListItem>>;
export type IssueDetail = Pick<
  IssueDetailResponse,
  "blocks" | "verdicts" | "followUps" | "statusParts"
> & {
  issue: WorkFacts;
};
export const NO_DETAIL: Omit<IssueDetail, "issue"> = {
  ...{ blocks: [], verdicts: [], followUps: [] },
  statusParts: { detail: null, steps: [], rounds: [] },
};
export type StatusVerdictFacts = IssueDetailResponse["verdicts"][number];
export type StatusCheckFacts = StatusVerdictFacts["checks"][number];
export type StatusEventFacts = NonNullable<StatusItem["timeline"]>[number];

export interface QuestionFacts {
  id: string;
  itemId: string;
  title: string;
  body: string;
  options: string[];
  urgency: "blocking" | "normal";
  askedAt: string;
}

export interface CapacityFacts {
  observedAt: string | null;
  slots: { used: number; total: number } | null;
  runners: { online: number; total: number } | null;
  accounts: {
    agent: string;
    state: "available" | "limited" | "needs_sign_in" | "unknown";
    resetsAt: string | null;
  }[];
}

/* Why: Read access of a request from outside. Every call takes the scope the request was authorized for; a reader returns only work that scope can see and `null` for anything else, so an answer can never tell a hidden item from a missing one. Readers are read-only: no reconcile, no dispatch, no tracker, GitHub or runner call. */
export interface RuntimeReader {
  listWork(scope: RuntimeReadScope): Promise<{ generatedAt: string; items: WorkFacts[] }>;
  getWork(scope: RuntimeReadScope, id: string): Promise<IssueDetail | null>;
  capacity(scope: RuntimeReadScope): Promise<CapacityFacts>;
  listQuestions(
    scope: RuntimeReadScope,
  ): Promise<{ generatedAt: string; questions: QuestionFacts[] }>;
}

export interface FakeRuntimeReader extends RuntimeReader {
  calls: {
    method: "listWork" | "getWork" | "capacity" | "listQuestions";
    scope: RuntimeReadScope;
    id?: string;
  }[];
}

/* Invariant: A reader over fixed items. It narrows by `scope.repositories` like a real reader must: an item whose repository is outside the scope, or unknown, is invisible. */
export function fakeRuntimeReader(options: {
  items?: WorkFacts[];
  details?: Record<string, Omit<IssueDetail, "issue">>;
  capacity?: CapacityFacts;
  questions?: QuestionFacts[];
  now?: () => Date;
  repositoryOf: (item: WorkFacts) => string | null;
}): FakeRuntimeReader {
  const items = options.items ?? [];
  const now = options.now ?? (() => new Date());
  const calls: FakeRuntimeReader["calls"] = [];
  const visible = (scope: RuntimeReadScope, item: WorkFacts): boolean => {
    const repository = options.repositoryOf(item);
    return repository !== null && scope.repositories.includes(repository);
  };
  return {
    calls,
    async listWork(scope) {
      calls.push({ method: "listWork", scope });
      return {
        generatedAt: now().toISOString(),
        items: items.filter((item) => visible(scope, item)),
      };
    },
    async getWork(scope, id) {
      calls.push({ method: "getWork", scope, id });
      const item = items.find((entry) => entry.id === id);
      if (item === undefined || !visible(scope, item)) return null;
      const detail = options.details?.[id] ?? NO_DETAIL;
      return { ...detail, issue: item };
    },
    async capacity(scope) {
      calls.push({ method: "capacity", scope });
      return options.capacity ?? { observedAt: null, slots: null, runners: null, accounts: [] };
    },
    async listQuestions(scope) {
      calls.push({ method: "listQuestions", scope });
      const shown = new Set(items.filter((item) => visible(scope, item)).map((item) => item.id));
      return {
        generatedAt: now().toISOString(),
        questions: (options.questions ?? []).filter((question) => shown.has(question.itemId)),
      };
    },
  };
}
