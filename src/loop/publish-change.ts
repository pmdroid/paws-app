import { publishedPullRequestBody } from "../core";
import {
  BranchMovedError,
  readyValue,
  RepositoryRefusedError,
  RepositoryUnavailableError,
} from "../git";
import { journalCaught } from "../journal";
import type { Change, ChangeRef, CodeHost, HostAnswer, RepositoryId } from "../plugins";
import { PullRequestWithheldError } from "./publication";

const BASE = "main";

export class ForeignPullError extends Error {
  override readonly name = "ForeignPullError";
  constructor(
    readonly branch: string,
    readonly pullNumber: number,
    readonly url: string | null = null,
  ) {
    super(
      `Branch ${branch} already has open pull request #${pullNumber}${url ? ` (${url})` : ""}, which belongs to other work. Paws did not push to the branch or change the pull request.`,
    );
  }
}

export type ChangeMember = Readonly<{ login: string; token: string }>;

export type PublishChangeInput = Readonly<{
  host: Pick<CodeHost, "changes" | "codeOwners" | "requestReviewers">;
  repository: RepositoryId;
  itemId: string;
  issue: string;
  closes?: boolean | string;
  title: string;
  description?: string;
  evidence: string;
  head: string;
  /* Invariant: The branch's commit on the host before the push. Null means that it had none. */
  expected: string | null;
  /* Why: Null means that Paws couldn't tell. */
  changed: readonly string[] | null;
  push(): Promise<{ branch: string; head: string }>;
  linkedPull?: number;
  /* Why: The host's list can lag behind the pull request that Paws recorded for this work. */
  recordedPull?: number;
  ownPulls?: readonly number[];
  reviewer?: string;
  member?: ChangeMember;
}>;

export type PublishedChange = Readonly<{
  outcome: "published";
  branch: string;
  head: string;
  pull: { number: number; url: string; body: string };
  evidence: string;
  memberRefused?: string;
}>;

export type PublishChangeResult =
  | PublishedChange
  | Readonly<{ outcome: "merged"; number: number; url: string; commit: string | null }>
  | Readonly<{ outcome: "closed"; number: number }>
  | Readonly<{ outcome: "foreign"; number: number; url: string }>
  | Readonly<{ outcome: "withheld"; number: number | null }>
  | Readonly<{ outcome: "nothing_to_open" }>;

/* Invariant: Pushes and opens only what Closeout accepted. */
export async function publishChange(input: PublishChangeInput): Promise<PublishChangeResult> {
  try {
    return await (input.linkedPull === undefined
      ? publishOwnChange(input)
      : publishLinkedChange(input, input.linkedPull));
  } catch (error) {
    if (error instanceof PullRequestWithheldError)
      return { outcome: "withheld", number: error.pullNumber };
    throw error;
  }
}

async function publishOwnChange(input: PublishChangeInput): Promise<PublishChangeResult> {
  const { host, repository, title } = input;
  const { changes } = host;
  const pushed = await input.push();
  const { branch, head } = pushed;
  const login = input.member?.login;
  const approval = input.member ? await mustApprove(input, input.member, head) : false;
  const member = approval ? undefined : input.member;
  const textWith = (line: string | null) => {
    const evidence = withOpenedBy(input.evidence, line);
    return { evidence, body: publishedPullRequestBody({ ...input, evidence }) };
  };
  const text = textWith(
    approval
      ? `Opened by the Paws GitHub App: @${login} owns a changed path in CODEOWNERS and must approve it.`
      : member
        ? `Opened by @${login}, who delegated it.`
        : null,
  );
  const updated = async (ref: ChangeRef, body: string) =>
    readyValue(await changes.edit(ref, { title, body }));
  const published = (change: Change, evidence: string): PublishedChange => ({
    outcome: "published",
    ...pushed,
    pull: { number: change.ref.number, url: change.url, body: change.body },
    evidence,
  });
  if (input.recordedPull !== undefined) {
    const recorded = await recordedChange(input, input.recordedPull, branch);
    if (recorded && "outcome" in recorded) return recorded;
    if (recorded) return published(await updated(recorded.ref, text.body), text.evidence);
  }
  const opened = await changes
    .open({
      repository,
      branch,
      expectedHead: head,
      base: BASE,
      title,
      body: text.body,
      ...(member ? { member } : {}),
    })
    .catch(async (error: unknown) => {
      if (!(error instanceof PullRequestWithheldError) || error.pullNumber !== null) throw error;
      throw new PullRequestWithheldError(await openNumber(input, branch));
    });
  switch (opened.outcome) {
    case "nothing_to_open":
      return { outcome: "nothing_to_open" };
    case "head_moved":
      // Why: The push has just worked, so the old head only means that the host is behind.
      if (opened.head === null || opened.head === input.expected)
        throw new RepositoryUnavailableError(`${branch} doesn't show the new commit yet`);
      throw new BranchMovedError(branch, opened.head);
    case "refused":
      throw new RepositoryRefusedError(`opening the pull request failed: ${opened.message}`);
    case "unavailable":
      // Why: A host that is down parks the work. One that only fails to open uses up the attempts.
      readyValue(await changes.find(repository, branch));
      throw new Error(`opening the pull request failed: ${opened.message}`);
    case "taken":
      return takenChange(input, branch, opened.why, opened.change);
  }
  const { change, memberRefused } = opened;
  const { ref } = change;
  const refusedText =
    memberRefused === undefined
      ? null
      : textWith(`Opened by the Paws GitHub App: GitHub refused @${login}'s token.`);
  if (opened.outcome === "found") {
    if (input.ownPulls && !input.ownPulls.includes(ref.number))
      return { outcome: "foreign", number: ref.number, url: change.url };
    const { body, evidence } = refusedText ?? text;
    return published(await updated(ref, body), evidence);
  }
  // Why: The pull request exists now. A failure here must not lose it, because the next try would take it for someone else's.
  const author = member && memberRefused === undefined ? member.login : null;
  if (input.reviewer && input.reviewer.toLowerCase() !== author?.toLowerCase())
    await host.requestReviewers?.(ref, [input.reviewer]).catch(() => null);
  if (!refusedText || memberRefused === undefined) return published(change, text.evidence);
  const corrected = await changes
    .edit(ref, { body: refusedText.body })
    .then(readyValue)
    .catch((error: unknown) => {
      journalCaught(error, "publishChange.memberRefused", input.itemId, "keeping its first text");
      return null;
    });
  return {
    ...(corrected ? published(corrected, refusedText.evidence) : published(change, text.evidence)),
    memberRefused,
  };
}

const mergedAt = (change: Change, head: string) =>
  change.state === "merged" && change.base.branch === BASE && change.head.commit === head;

const mergedResult = ({ ref, url, mergeCommit }: Change): PublishChangeResult => ({
  outcome: "merged",
  number: ref.number,
  url,
  commit: mergeCommit,
});

/* Invariant: Null means that the recorded pull request says nothing about this head. */
async function recordedChange(
  { host: { changes }, repository, head }: PublishChangeInput,
  number: number,
  branch: string,
): Promise<Change | PublishChangeResult | null> {
  const change = readyValue(await changes.read({ repository, number }));
  if (!change) throw new RepositoryRefusedError(`Pull request #${number} doesn't exist.`);
  if (change.base.branch !== BASE) return null;
  if (change.state === "open") return change.head.branch === branch ? change : null;
  if (change.head.commit !== head) return null;
  if (change.state === "merged") return mergedResult(change);
  const others = readyValue(await changes.find(repository, branch));
  const merged = others.find((other) => mergedAt(other, head));
  return merged ? mergedResult(merged) : { outcome: "closed", number };
}

async function takenChange(
  { host }: PublishChangeInput,
  branch: string,
  why: "foreign" | "closed" | "merged",
  ref: ChangeRef,
): Promise<PublishChangeResult> {
  if (why === "closed") return { outcome: "closed", number: ref.number };
  const change = readyValue(await host.changes.read(ref));
  if (!change) throw new RepositoryUnavailableError(`${branch}: #${ref.number} can't be read`);
  return why === "foreign"
    ? { outcome: "foreign", number: ref.number, url: change.url }
    : mergedResult(change);
}

async function publishLinkedChange(
  input: PublishChangeInput,
  number: number,
): Promise<PublishChangeResult> {
  const { changes } = input.host;
  const ref = { repository: input.repository, number };
  const read = async (): Promise<Change | PublishChangeResult> => {
    const change = readyValue(await changes.read(ref));
    if (!change) throw new RepositoryRefusedError(`Pull request #${number} doesn't exist.`);
    if (change.state === "open") return change;
    return mergedAt(change, input.head) ? mergedResult(change) : { outcome: "closed", number };
  };
  const before = await read();
  if ("outcome" in before) return before;
  const pushed = await input.push();
  const change = await read();
  if ("outcome" in change) return change;
  const marker = publishedMarker(pushed.head);
  const comments = readyValue(await changes.comments(ref));
  if (!comments.some(({ body }) => body.includes(marker)))
    readyValue(
      await changes.comment(ref, `${publishedPullRequestBody(input).trim()}\n\n${marker}`),
    );
  return {
    outcome: "published",
    ...pushed,
    pull: { number, url: change.url, body: change.body },
    evidence: input.evidence,
  };
}

export const publishedMarker = (head: string) => `<!-- paws:published:${head} -->`;

async function mustApprove(
  { host, repository, changed, itemId }: PublishChangeInput,
  member: ChangeMember,
  head: string,
): Promise<boolean> {
  if (!changed?.length || !host.codeOwners) return false;
  const owners: HostAnswer<readonly string[]> = await host.codeOwners(repository, head, changed);
  if (owners.state === "ready") return owners.value.includes(member.login.toLowerCase());
  journalCaught(
    new Error(owners.message),
    "publishChange.codeOwners",
    itemId,
    "opening as the member",
  );
  return false;
}

async function openNumber(
  { host, repository }: PublishChangeInput,
  branch: string,
): Promise<number | null> {
  const found = await host.changes.find(repository, branch).catch(() => null);
  if (found?.state !== "ready") return null;
  return found.value.find(({ state }) => state === "open")?.ref.number ?? null;
}

function withOpenedBy(evidence: string, line: string | null): string {
  if (!line) return evidence;
  const paragraphs = evidence.split("\n\n");
  const credit = paragraphs.findIndex((paragraph) => paragraph.startsWith("Credit:"));
  if (credit < 0) return [evidence, line].filter(Boolean).join("\n\n");
  paragraphs[credit] = `${paragraphs[credit]}\n${line}`;
  return paragraphs.join("\n\n");
}
