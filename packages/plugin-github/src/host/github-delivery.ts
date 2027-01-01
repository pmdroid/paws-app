import type {
  CodeHostDelivery,
  HostDeliveryDetail,
  HostFeedback,
  HostFeedbackActor,
} from "../../../../src/plugins/api";

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : {};
}

function id(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function actor(value: unknown): HostFeedbackActor {
  const user = fields(value);
  return { id: id(user.id), login: text(user.login), bot: user.type === "Bot" };
}

export function gitHubFeedback(value: unknown): HostFeedback | null {
  const comment = fields(value);
  const commentId = id(comment.id);
  if (commentId === null) return null;
  const state = text(comment.state)?.toLowerCase();
  const app = fields(comment.performed_via_github_app).id;
  return {
    id: commentId,
    actor: actor(comment.user),
    viaApp: typeof app === "string" || typeof app === "number" ? String(app) : null,
    body: text(comment.body) ?? "",
    url: text(comment.html_url),
    state:
      state === "changes_requested" || state === "commented" || state === "approved"
        ? state
        : "other",
    commit: text(comment.commit_id),
    reviewId: id(comment.pull_request_review_id),
    replyTo: id(comment.in_reply_to_id),
    path: text(comment.path),
    line: id(comment.line ?? comment.original_line),
  };
}

function checks(event: string, payload: Fields): HostDeliveryDetail {
  const source =
    event === "status"
      ? "status"
      : event === "check_suite"
        ? "suite"
        : event === "check_run"
          ? "run"
          : "workflow";
  const run = fields(payload[event]);
  const suite = source === "suite" ? run : source === "run" ? fields(run.check_suite) : {};
  const commit = text(source === "status" ? payload.sha : (run.head_sha ?? suite.head_sha));
  const branch = text(source === "workflow" ? run.head_branch : suite.head_branch);
  const branches =
    source === "status" && Array.isArray(payload.branches)
      ? payload.branches.flatMap((ref) => text(fields(ref).name) ?? [])
      : branch
        ? [branch]
        : [];
  const app = suite.app ?? run.app;
  // Invariant: A run can't describe a suite on a different commit.
  const matches =
    (suite.head_sha === undefined || suite.head_sha === commit) &&
    (suite.head_branch == null || typeof suite.head_branch === "string");
  return {
    kind: "checks",
    source,
    commit,
    branches,
    completed: source === "status" ? payload.state !== "pending" : payload.action === "completed",
    failed:
      source === "status"
        ? payload.state === "failure" || payload.state === "error"
        : ["failure", "timed_out", "action_required"].includes(String(run.conclusion)),
    suiteId: matches ? id(suite.id) : null,
    origin: app == null ? "unknown" : fields(app).slug === "github-actions" ? "native" : "external",
  };
}

type ChangeAction = Extract<HostDeliveryDetail, { kind: "change" }>["action"];

function changeAction({ action, changes }: Fields, merged: boolean): ChangeAction {
  switch (action) {
    case "ready_for_review":
      return "ready";
    case "converted_to_draft":
      return "draft";
    case "synchronize":
      return "updated";
    case "closed":
      return merged ? "merged" : "closed";
    case "reopened":
      return "reopened";
    case "enqueued":
    case "dequeued":
      return "queued";
    case "edited":
      // Why: GitHub reports a new base branch as an edit too.
      return fields(changes).base === undefined ? "other" : "retargeted";
    default:
      return "other";
  }
}

function detailOf(event: string, payload: Fields, repository: Fields): HostDeliveryDetail {
  const defaultBranch = text(repository.default_branch);
  if (
    event === "check_suite" ||
    event === "check_run" ||
    event === "status" ||
    event === "workflow_run"
  )
    return checks(event, payload);
  if (event === "merge_group") return { kind: "queue" };
  if (event === "push") {
    const ref = text(payload.ref);
    if (ref?.startsWith("refs/heads/"))
      return {
        kind: "branch",
        branch: ref.slice("refs/heads/".length),
        defaultBranch,
        deleted: payload.deleted === true,
        commit: payload.deleted === true ? null : text(payload.after),
      };
  }
  const pull = fields(payload.pull_request);
  const head = fields(pull.head);
  const target = {
    repositoryId: id(repository.id),
    headRepositoryId: id(fields(head.repo).id),
    branch: text(head.ref),
    head: text(head.sha),
  };
  const { action } = payload;
  if (event === "pull_request") {
    const base = fields(pull.base);
    const mergedAt = Date.parse(text(pull.merged_at) ?? "");
    return {
      kind: "change",
      ...target,
      action: changeAction(payload, pull.merged === true),
      actor: actor(payload.sender),
      defaultBranch,
      base: text(base.ref),
      headRepository: text(fields(head.repo).full_name),
      baseRepository: text(fields(base.repo).full_name),
      mergedAt: Number.isFinite(mergedAt) ? mergedAt : null,
      mergeCommit: text(pull.merge_commit_sha),
    };
  }
  const linkedChange = fields(payload.issue).pull_request;
  if (
    event === "pull_request_review" ||
    event === "pull_request_review_comment" ||
    (event === "issue_comment" &&
      linkedChange !== null &&
      typeof linkedChange === "object" &&
      !Array.isArray(linkedChange))
  ) {
    const review = event === "pull_request_review";
    return {
      kind: "feedback",
      ...target,
      source: review ? "review" : event === "issue_comment" ? "conversation" : "inline",
      action:
        action === (review ? "submitted" : "created")
          ? "published"
          : action === "edited"
            ? "edited"
            : action === "deleted"
              ? "deleted"
              : "other",
      feedback: gitHubFeedback(review ? payload.review : payload.comment),
    };
  }
  return { kind: "notice" };
}

export function gitHubDelivery(
  event: string,
  value: unknown,
): Omit<CodeHostDelivery, "deliveryId" | "connection"> {
  const payload = fields(value);
  const repo = fields(payload.repository);
  const owner = text(fields(repo.owner).login);
  const name = text(repo.name);
  const fromParts = owner && name ? owner + "/" + name : null;
  const full = text(repo.full_name);
  const conflict = full && fromParts && full.toLowerCase() !== fromParts.toLowerCase();
  const number = id(
    event === "issue_comment" && payload.issue != null
      ? fields(payload.issue).number
      : (fields(payload.pull_request).number ?? fields(payload.issue).number),
  );
  return {
    event,
    repository: conflict ? null : (full ?? fromParts),
    pullNumber: number !== null && number <= 2147483647 ? number : null,
    detail: conflict ? { kind: "notice" } : detailOf(event, payload, repo),
  };
}
