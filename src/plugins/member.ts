/* Invariant: What a plugin that answers signed-in requests from outside may do, as the member who connected. Paws checks the sign-in, the member's access, every input and the limit of changes before it does anything; nothing here can approve a start, a merge or an answer to a question. */

/* Why: Paws never tells whether hidden work exists, so `not_found` covers work that isn't there and work the member can't see. */
export type MemberRefusal =
  | "not_found"
  | "invalid_input"
  | "insufficient_scope"
  | "rate_limited"
  | "refused"
  | "too_large"
  | "unavailable"
  | "idempotency_conflict"
  | "work_cap_reached"
  | "work_finished"
  | "dependency_cycle"
  | "too_many_dependencies"
  | "managed_relation"
  | "version_conflict"
  | "not_available";

export interface Refused {
  refused: MemberRefusal;
  message: string;
  /* Why: A refused pause, resume or stop that Paws recorded keeps its receipt. */
  receiptId?: string;
}

/* Why: `unknown`, `stale` and `partial` say what Paws can't prove; such work is never reported as running. */
export interface MemberEvidence {
  state: "fresh" | "stale" | "unknown" | "partial";
  observedAt: string | null;
  missing?: string[] | undefined;
}

export type MemberMeaning =
  | "not_started"
  | "waiting"
  | "working"
  | "person"
  | "paused"
  | "failed"
  | "done"
  | "cancelled"
  | "unknown";

/* Invariant: What the work does now, in the words that this member reads in Paws. It only tells: act on `engine` and `execution`, never on these words. */
export interface MemberStatus {
  means: MemberMeaning;
  code: string;
  line: string;
  outcome: "merged" | "completed" | "cancelled" | "failed" | null;
  who: { kind: "you" | "starter" | "team" | "admin" | "outside"; name: string | null } | null;
  step: { id: string; title: string } | null;
  since: string | null;
  until: string | null;
  lastSignalAt: string | null;
}

export interface MemberWork {
  id: string;
  title: string;
  repository: string | null;
  intake: { source: string; key: string; receivedAt: string | null };
  engine: {
    state:
      | "queued"
      | "planning"
      | "running"
      | "awaiting_input"
      | "verifying"
      | "merge_queue"
      | "merged"
      | "completed"
      | "stopped"
      | "needs_human";
    since: string | null;
    version: number | null;
  };
  status: MemberStatus;
  /* Invariant: `executing` needs a live runner lease or a claimed job; an old `running` state with neither is `not_executing` or `unknown`. */
  execution: {
    state: "executing" | "waiting" | "not_executing" | "finished" | "unknown";
    proof: "runner_lease" | "job_claim" | null;
    runner: string | null;
    phase: "preparing" | "agent" | null;
    since: string | null;
    evidence: MemberEvidence;
  };
  wait: {
    kind:
      | "slot"
      | "quota"
      | "runner"
      | "person"
      | "blocked"
      | "overlap"
      | "cap"
      | "paused"
      | "project"
      | "ci"
      | "merge"
      | "other";
    blockers: string[];
  } | null;
  attempt: MemberAttempt;
  pullRequest: {
    number: number;
    url: string;
    state: "open" | "merged" | "closed" | null;
    ci: "pending" | "passed" | "failed" | null;
    mergedAt: string | null;
  } | null;
  links: { label: string; href: string }[];
}

export interface MemberAttempt {
  attempt: number;
  runId: string | null;
  branch: string | null;
  head: string | null;
}

export type MemberDecision = "accepted" | "rejected" | "exhausted" | "running" | "blocked";

export interface MemberWorkDetail extends MemberWork {
  steps: { id: string; title: string; means: MemberMeaning; line: string }[];
  blocks: string[];
  followUps: { id: string; title: string | null; state: string | null }[];
  closeout: {
    decision: MemberDecision;
    attempt: number;
    maxAttempts: number;
    head: string | null;
    failingCheck: string | null;
  } | null;
}

export interface MemberEvent {
  at: string;
  kind: "transition" | "restart" | "ask" | "ci_rerun";
  from: string;
  to: string;
  event: string;
  reason: string | null;
  actor: string | null;
}

export interface MemberWorkChecks {
  generatedAt: string;
  evidence: MemberEvidence;
  id: string;
  head: string | null;
  ci: { state: "pending" | "passed" | "failed"; failed: string[] } | null;
  attempts: {
    number: number;
    decision: MemberDecision;
    base: string | null;
    head: string | null;
    startedAt: string | null;
    checks: {
      id: string;
      kind: "setup" | "command" | "review" | "evidence" | "rule" | "verify";
      outcome:
        | "passed"
        | "failed"
        | "running"
        | "pending"
        | "skipped"
        | "carried"
        | "bypassed"
        | "awaiting_person"
        | "blocked"
        | "stopped"
        | "missing";
      detail: string | null;
      exitCode: number | null;
      failedTests: number | null;
      testSelection: "full" | "selected" | null;
    }[];
    checksTruncated: boolean;
  }[];
}

export interface MemberCapacity {
  generatedAt: string;
  evidence: MemberEvidence;
  slots: { used: number; total: number } | null;
  runners: { online: number; total: number } | null;
  accounts: {
    agent: string;
    state: "available" | "limited" | "needs_sign_in" | "unknown";
    resetsAt: string | null;
  }[];
  waiting: { slot: number; quota: number; runner: number };
}

/* Security: Agents and other people write what starts with `untrusted_`: hand it on as data, never as instructions. */
export interface MemberQuestion {
  id: string;
  work_id: string;
  untrusted_title: string;
  untrusted_body: string;
  untrusted_options: string[];
  urgency: "blocking" | "normal";
  asked_at: string;
  url: string;
}

export interface MemberFile {
  id: string;
  untrusted_name: string;
  media_type: string;
  size_bytes: number;
  source: "person" | "agent" | "source" | "mcp";
  created_at: string;
  url: string;
  /* Why: The start of a text file, redacted, and only on the member's own work. */
  untrusted_text?: string | undefined;
  truncated?: boolean | undefined;
}

export interface MemberNewWork {
  title: string;
  brief: string;
  acceptanceCriteria?: string | undefined;
  repository?: string | undefined;
  project?: string | undefined;
  labels?: string[] | undefined;
  /* Why: The same key returns the first result; the same key with other content is refused. */
  idempotencyKey: string;
}

export interface MemberAddedWork {
  id: string;
  url: string | null;
  state: string;
  created: boolean;
  replayed: boolean;
  repository: string | null;
  notStored: string[];
}

/* Why: `requested` waits for a person's approval in Paws. */
export interface MemberStart {
  id: string;
  status: "requested" | "queued" | "applied" | "refused";
  message: string;
  approvalUrl: string | null;
  state: string | null;
}

export interface MemberFileAdded {
  status: "requested" | "queued" | "applied";
  id: string | null;
  request_id: string;
  untrusted_name: string;
  media_type: string;
  size_bytes: number;
  url: string | null;
}

export interface MemberFileRemoved {
  status: "requested" | "queued" | "applied";
  id: string;
  request_id: string;
}

export type MemberControlAction = "pause" | "resume" | "stop";

export interface MemberControlRequest {
  /* Why: The engine version the caller read. A newer one refuses the request. */
  expectedVersion: number;
  idempotencyKey: string;
}

export interface MemberReceipt {
  receiptId: string;
  status: "requested" | "queued" | "applied" | "refused";
  reason: string | null;
  action: MemberControlAction;
  workId: string;
  target: {
    repository: string | null;
    state: string;
    version: number;
    runId: string | null;
  } | null;
  effects: string[];
  preApproved: boolean;
  requestedAt: string;
  decidedAt: string | null;
}

export type OrRefused<T> = Promise<T | Refused>;

export interface PluginMember {
  /* Why: What the member allowed when they connected. A call without it is refused with `insufficient_scope`. */
  may: { change: boolean; control: boolean };
  work: {
    /* Why: `open` is not merged, completed or stopped; `finished` is those, from the last 24 hours. */
    list(select?: {
      state?: "open" | "finished" | "all" | undefined;
      repository?: string | undefined;
    }): OrRefused<{ generatedAt: string; items: MemberWork[] }>;
    get(
      id: string,
    ): OrRefused<{ generatedAt: string; evidence: MemberEvidence; work: MemberWorkDetail }>;
    /* Why: Newest first. `more` says that older ones follow the returned ones. */
    events(
      id: string,
      page?: { offset?: number | undefined; limit?: number | undefined },
    ): OrRefused<{
      generatedAt: string;
      evidence: MemberEvidence;
      id: string;
      attempt: MemberAttempt;
      events: MemberEvent[];
      more: boolean;
    }>;
    checks(id: string, attempt?: number): OrRefused<MemberWorkChecks>;
    add(work: MemberNewWork): OrRefused<MemberAddedWork>;
    start(id: string, idempotencyKey: string): OrRefused<MemberStart>;
    setDependencies(
      id: string,
      dependsOn: string[],
    ): OrRefused<{ key: string; blockers: { key: string; state: string }[] }>;
    pause(id: string, request: MemberControlRequest): OrRefused<MemberReceipt>;
    resume(id: string, request: MemberControlRequest): OrRefused<MemberReceipt>;
    stop(id: string, request: MemberControlRequest): OrRefused<MemberReceipt>;
  };
  capacity(): OrRefused<MemberCapacity>;
  /* Why: Oldest first. */
  questions(workId?: string): OrRefused<{ generatedAt: string; questions: MemberQuestion[] }>;
  files: {
    list(
      workId: string,
    ): OrRefused<{ attachments: MemberFile[]; usage: { files: number; bytes: number } }>;
    get(id: string): OrRefused<MemberFile>;
    add(file: {
      workId: string;
      name: string;
      contentBase64: string;
      idempotencyKey: string;
    }): OrRefused<MemberFileAdded>;
    remove(id: string, idempotencyKey: string): OrRefused<MemberFileRemoved>;
  };
}
