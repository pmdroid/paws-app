import {
  latestMergeJobSummarySteps,
  getItemPullRequestSteps,
  getPullRequestTextSteps,
  getWorkItemSteps,
  savePullRequestTextSteps,
  type Db,
  type PullRequestDraft,
  type PullRequestText,
} from "../db";
import {
  publishedPullRequestBody,
  PullRequestWithheldError,
  readPullRequestText,
  updatePullRequestText,
  type GitHubBinding,
} from "../github";
import { closesIssue, pullRequestTitleFor, withLeftForLater } from "../core";
import { formatStoredPullRequestCloseout } from "../closeout";

const CLOSED_STATES = new Set(["merged", "completed", "cancelled"]);

export async function applyPullRequestDraft(input: {
  store: Db;
  itemId: string;
  issue: string;
  draft: PullRequestDraft;
  previous: PullRequestDraft | null;
  repository: { owner: string; repo: string } | null;
  github: GitHubBinding | null;
  now: number;
  status: (line: string) => void;
  journal?: (line: string) => void;
  stopped: () => Promise<boolean>;
  publishable?: () => Promise<boolean>;
  signal?: AbortSignal;
}): Promise<"updated" | "unchanged" | "no_pull" | "failed" | "stopped" | "withheld"> {
  const { store } = input;
  const [pull, item] = await store.run(function* (q) {
    const row = yield* getItemPullRequestSteps(q, input.itemId);
    return [row, yield* getWorkItemSteps(q, input.itemId)] as const;
  });
  const state = item?.state;
  if (pull && item?.linkedPull) return "unchanged";
  if (!pull || !item || !input.repository || !input.github || !state || CLOSED_STATES.has(state))
    return "no_pull";
  const { tokenProvider, ...app } = input.github;
  const target = {
    ...(tokenProvider ? { tokenProvider, client: app.client } : app),
    owner: input.repository.owner,
    repo: input.repository.repo,
    number: pull.pullNumber,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.publishable ? { publishable: input.publishable } : {}),
  };
  const closes = closesIssue(item);
  const title = pullRequestTitleFor(item, input.draft.title);
  const text = { issue: input.issue, closes };
  try {
    if (await input.stopped()) return "stopped";
    let written = await store.run((q) => getPullRequestTextSteps(q, input.itemId));
    if (written && sameText(written, text, title, input.draft)) return "unchanged";
    const live = await readPullRequestText(target);
    if (await input.stopped()) return "stopped";
    if (!live.open) return "no_pull";
    if (!written) {
      written = recoveredText(text, live, [
        input.previous
          ? withLeftForLater(input.previous.body, input.previous.remaining ?? [])
          : undefined,
        await acceptedSummary(store, input.itemId),
      ]);
      const recovered = written;
      await store.run((q) => savePullRequestTextSteps(q, input.itemId, recovered, input.now));
      if (sameText(written, text, title, input.draft)) return "unchanged";
    }
    const evidence = refreshCloseout(written.evidence);
    const body = textBody(evidence, text, input.draft);
    await updatePullRequestText({ ...target, title, body });
    if (await input.stopped()) return "stopped";
    const saved = { title, body, evidence };
    await store.run((q) => savePullRequestTextSteps(q, input.itemId, saved, input.now));
    return "updated";
  } catch (error) {
    if (input.signal?.aborted || (await input.stopped())) return "stopped";
    if (error instanceof PullRequestWithheldError) return "withheld";
    const reason = error instanceof Error ? error.message : String(error);
    input.status(`Couldn't update the pull request title: ${reason}`);
    input.journal?.(
      `pull-request-text item=${input.itemId} pull=${pull.pullNumber} failed error=${reason}`,
    );
    return "failed";
  }
}

function refreshCloseout(evidence: string): string {
  const legacy = /^(Closeout: accepted\n[\s\S]*?)\n\n(Risk: [^\n]+)(?=\n\n|$)/.exec(evidence);
  if (!legacy) return evidence;
  const [prefix, summary = "", risk = ""] = legacy;
  return formatStoredPullRequestCloseout(summary, risk) + evidence.slice(prefix.length);
}

/** The issue key the body is written for, and whether the body closes that issue. */
type BodyIssue = { issue: string; closes: boolean | string };

function textBody(evidence: string, issue: BodyIssue, draft: PullRequestDraft): string {
  return publishedPullRequestBody({
    ...issue,
    description: withLeftForLater(draft.body, draft.remaining ?? []),
    evidence,
  });
}

function sameText(
  written: PullRequestText,
  issue: BodyIssue,
  title: string,
  draft: PullRequestDraft,
): boolean {
  return title === written.title && textBody(written.evidence, issue, draft) === written.body;
}

async function acceptedSummary(store: Db, itemId: string): Promise<string | undefined> {
  return (await store.run((q) => latestMergeJobSummarySteps(q, itemId))) ?? undefined;
}

function recoveredText(
  issue: BodyIssue,
  live: { title: string; body: string },
  hints: readonly (string | undefined)[],
): PullRequestText {
  const head = publishedPullRequestBody({ ...issue, evidence: "" }).trimEnd();
  const rest =
    head === ""
      ? live.body
      : live.body.startsWith(`${head}\n\n`)
        ? live.body.slice(head.length + 2)
        : null;
  const trimmed = rest?.trim();
  if (trimmed)
    for (const evidence of candidateEvidence(trimmed, hints)) {
      const description = trimmed.slice(0, trimmed.length - evidence.length).trim();
      const rebuilt = publishedPullRequestBody({
        ...issue,
        ...(description ? { description } : {}),
        evidence,
      });
      if (rebuilt === live.body) return { title: live.title, body: live.body, evidence };
    }
  throw new Error("its body no longer matches what Paws published");
}

function* candidateEvidence(trimmed: string, hints: readonly (string | undefined)[]) {
  const [description, summary] = hints;
  if (description?.trim() && trimmed.startsWith(`${description.trim()}\n\n`))
    yield trimmed.slice(description.trim().length + 2).trim();
  const lead = summary?.trim();
  if (lead) {
    if (trimmed.startsWith(lead)) yield trimmed;
    const at = trimmed.indexOf(`\n\n${lead}`);
    if (at >= 0) yield trimmed.slice(at + 2);
  }
}
