import { z } from "zod";
import { denialReason, readBranchTip, readReviewThreads } from "../github";
import type {
  Change,
  ChangeComment,
  ChangeRef,
  HostAccount,
  HostChanges,
  OpenChange,
  OpenChangeResult,
} from "../../../../src/plugins/api";
import { answered, gitHubFailure, parsed, type GitHubAccount, type SignedIn } from "./github-api";

const userSchema = z
  .object({ login: z.string(), type: z.string().optional() })
  .nullable()
  .transform((user): HostAccount | null =>
    user ? { login: user.login, bot: user.type === "Bot" } : null,
  );
const endSchema = z.object({
  ref: z.string(),
  sha: z.string(),
  repo: z.object({ full_name: z.string() }).nullable(),
});
const pullSchema = z.object({
  draft: z.boolean().optional(),
  node_id: z.string().optional(),
  number: z.number(),
  html_url: z.string(),
  title: z.string(),
  body: z.string().nullish(),
  state: z.enum(["open", "closed"]),
  user: userSchema,
  head: endSchema,
  base: endSchema,
  merged_at: z.string().nullish(),
  merge_commit_sha: z.string().nullish(),
  created_at: z.string(),
});
export const commentSchema = z.object({
  id: z.number(),
  user: userSchema,
  body: z.string().nullish(),
  html_url: z.string(),
  created_at: z.string(),
});
const reviewSchema = commentSchema
  .omit({ created_at: true })
  .extend({ submitted_at: z.string().nullish() });

function toChange(repository: string, pull: z.infer<typeof pullSchema>): Change {
  const merged = Boolean(pull.merged_at);
  return {
    ref: { repository, number: pull.number },
    url: pull.html_url,
    ...(pull.draft === undefined ? {} : { draft: pull.draft }),
    title: pull.title,
    body: pull.body ?? "",
    state: merged ? "merged" : pull.state,
    author: pull.user,
    head: { branch: pull.head.ref, commit: pull.head.sha },
    base: { branch: pull.base.ref, commit: pull.base.sha },
    // Why: GitHub also fills this in for an open pull request, with a commit that is only a test.
    mergeCommit: merged ? (pull.merge_commit_sha ?? null) : null,
    createdAt: Date.parse(pull.created_at),
  };
}

export const toComment = (comment: z.infer<typeof commentSchema>, kind: ChangeComment["kind"]) => ({
  id: String(comment.id),
  kind,
  author: comment.user,
  body: comment.body ?? "",
  url: comment.html_url,
  createdAt: Date.parse(comment.created_at),
});

/* Why: GitHub keeps the base commit from the last push. The base branch may be further by now. */
export async function atBaseTip(repo: SignedIn, change: Change): Promise<Change> {
  if (change.state !== "open") return change;
  const commit = await readBranchTip({ ...repo, branch: change.base.branch });
  return commit === null ? change : { ...change, base: { ...change.base, commit } };
}

export async function readPull(repo: SignedIn, ref: ChangeRef) {
  const response = await repo.send("GET", `/pulls/${ref.number}`);
  if (response.status === 404) return null;
  const pull = parsed(response, pullSchema, `pull request #${ref.number}`);
  return { change: toChange(ref.repository, pull), response };
}

export async function readChange(repo: SignedIn, ref: ChangeRef): Promise<Change | null> {
  return (await readPull(repo, ref))?.change ?? null;
}

async function listChanges(repo: SignedIn, repository: string, branch: string): Promise<Change[]> {
  const query = new URLSearchParams({
    head: `${repo.owner}:${branch}`,
    state: "all",
    sort: "created",
    direction: "desc",
  });
  const pulls = await repo.pages(`/pulls?${query}`, pullSchema);
  // Why: A fork of the same owner can have a branch with this name too.
  const own = ({ head, base }: z.infer<typeof pullSchema>) =>
    head.ref === branch && head.repo !== null && head.repo.full_name === base.repo?.full_name;
  return pulls.filter(own).map((pull) => toChange(repository, pull));
}

async function openChange(repo: SignedIn, input: OpenChange): Promise<OpenChangeResult> {
  const { repository, branch, base, member } = input;
  const head = await readBranchTip({ ...repo, branch });
  if (head !== input.expectedHead) return { outcome: "head_moved", head };
  const existing = async () => {
    const changes = await listChanges(repo, repository, branch);
    const open = changes.find((change) => change.state === "open" && change.base.branch === base);
    return { changes, open: open && (await atBaseTip(repo, open)) };
  };
  const { changes, open } = await existing();
  if (open) return { outcome: "found", change: open };
  const atHead = changes.filter(
    (change) =>
      change.state !== "open" && change.base.branch === base && change.head.commit === head,
  );
  const used = atHead.find((change) => change.state === "merged") ?? atHead[0];
  if (used && used.state !== "open") return { outcome: "taken", why: used.state, change: used.ref };

  const body = {
    ...(input.draft ? { draft: true } : {}),
    title: input.title,
    head: branch,
    base,
    body: input.body,
  };
  let refused: { memberRefused?: string } = {};
  const create = async () => {
    if (!member || refused.memberRefused) return repo.send("POST", "/pulls", body);
    const response = await repo.send("POST", "/pulls", body, member.token);
    if (![401, 403, 404].includes(response.status)) return response;
    refused = { memberRefused: `GitHub refused ${member.login}'s token (${response.status}).` };
    return repo.send("POST", "/pulls", body);
  };
  let created = await create();
  if (
    created.status === 422 &&
    input.draft &&
    /draft.*(?:not supported|not available|not enabled|unsupported|not allowed|unavailable)/i.test(
      denialReason(created.body) ?? "",
    )
  ) {
    delete body.draft;
    created = await create();
  }
  if (created.status === 422) {
    const message = denialReason(created.body) ?? "GitHub answered 422.";
    if (/no commits between/i.test(message)) return { outcome: "nothing_to_open" };
    const found = /pull request already exists/i.test(message) && (await existing()).open;
    return found
      ? { outcome: "found", change: found, ...refused }
      : { outcome: "refused", message };
  }
  const change = toChange(repository, parsed(created, pullSchema, "the new pull request"));
  // Why: The change exists now. An error here would lose it, and the next try would find a change that nobody knows.
  const opened = await atBaseTip(repo, change).catch(() => change);
  return {
    outcome: "opened",
    change: input.draft && !body.draft ? { ...opened, draft: false } : opened,
    ...refused,
  };
}

async function listComments(repo: SignedIn, { number }: ChangeRef): Promise<ChangeComment[]> {
  const [conversation, reviews, inline] = await Promise.all([
    repo.pages(`/issues/${number}/comments`, commentSchema),
    repo.pages(`/pulls/${number}/reviews`, reviewSchema),
    repo.pages(`/pulls/${number}/comments`, commentSchema),
  ]);
  const threads = inline.length
    ? await readReviewThreads({ ...repo, prNumber: number, includeResolved: true })
    : [];
  const threadOf = (comment: number) => {
    const thread = threads.find((each) => each.comments.some((c) => c.databaseId === comment));
    return thread?.id && thread.path !== null
      ? { thread: { id: thread.id, path: thread.path, line: thread.line } }
      : {};
  };
  return [
    ...conversation.map((comment) => toComment(comment, "conversation")),
    ...reviews.flatMap(({ submitted_at, ...review }) =>
      submitted_at && review.body
        ? [toComment({ ...review, created_at: submitted_at }, "review")]
        : [],
    ),
    ...inline.map((comment) => ({ ...toComment(comment, "inline"), ...threadOf(comment.id) })),
  ].sort((a, b) => a.createdAt - b.createdAt);
}

export function gitHubChanges(account: GitHubAccount, now: () => number): HostChanges {
  const on = <T>(
    repository: string,
    call: Parameters<HostChanges["read"]>[1],
    read: (repo: SignedIn) => Promise<T>,
  ) => answered(now, call, async () => read(await account.signIn(repository, call)));
  const patch = (ref: ChangeRef, body: object, call: Parameters<HostChanges["read"]>[1]) =>
    on(ref.repository, call, async (repo) => {
      const response = await repo.send("PATCH", `/pulls/${ref.number}`, body);
      const pull = parsed(response, pullSchema, `pull request #${ref.number}`);
      return atBaseTip(repo, toChange(ref.repository, pull));
    });
  return {
    read: (ref, call) =>
      on(ref.repository, call, async (repo) => {
        const change = await readChange(repo, ref);
        return change && atBaseTip(repo, change);
      }),
    find: (repository, branch, call) =>
      on(repository, call, async (repo) => {
        const changes = await listChanges(repo, repository, branch);
        return Promise.all(changes.map((change) => atBaseTip(repo, change)));
      }),
    markReady(ref, call) {
      return on(ref.repository, call, async (repo): Promise<"ready" | "closed"> => {
        const pull = await repo.get(`/pulls/${ref.number}`, pullSchema);
        if (pull.state !== "open") return "closed";
        if (!pull.draft) return "ready";
        if (!pull.node_id) throw new Error("GitHub omitted the draft node ID.");
        const response = await repo.client.request({
          method: "POST",
          path: "/graphql",
          token: repo.token,
          ...(repo.signal ? { signal: repo.signal } : {}),
          body: {
            query:
              "mutation MarkReady($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }",
            variables: { id: pull.node_id },
          },
        });
        const result = z.object({
          data: z.object({
            markPullRequestReadyForReview: z.object({
              pullRequest: z.object({ isDraft: z.literal(false) }),
            }),
          }),
        });
        if (!result.safeParse(response.body).success) {
          const current = await readChange(repo, ref);
          if (current?.state !== "open") return "closed";
          if (current.draft)
            throw new Error(
              denialReason(response.body) ?? "GitHub could not mark the draft ready.",
            );
        }
        return "ready";
      });
    },
    async open(input, call) {
      try {
        return await openChange(await account.signIn(input.repository, call), input);
      } catch (error) {
        call?.signal?.throwIfAborted();
        const { state, message } = gitHubFailure(error, now());
        return { outcome: state, message };
      }
    },
    edit: (ref, { title, body }, call) => patch(ref, { title, body }, call),
    close: (ref, call) => patch(ref, { state: "closed" }, call),
    comments: (ref, call) => on(ref.repository, call, (repo) => listComments(repo, ref)),
    comment: (ref, body, call) =>
      on(ref.repository, call, async (repo) => {
        const response = await repo.send("POST", `/issues/${ref.number}/comments`, { body });
        return toComment(parsed(response, commentSchema, "the new comment"), "conversation");
      }),
    editComment: (ref, id, body, call) =>
      on(ref.repository, call, async (repo) => {
        const path = `/issues/comments/${encodeURIComponent(id)}`;
        const response = await repo.send("PATCH", path, { body });
        return toComment(parsed(response, commentSchema, "the comment"), "conversation");
      }),
  };
}
