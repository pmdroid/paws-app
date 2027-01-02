import { markedReadySteps, pullDraftSteps, type Db } from "../db";
import { mayGoOn, type MergePublication, type MergeStep } from "../merge";
import { readyValue } from "../git";
import type { FailedCiCheck } from "../merge";
import { judgeChangeCi, readChangeCi } from "./change-ci";
import { isPawsComment } from "./review-replies";

type MergeSettings = ReturnType<
  typeof import("../repository-config").resolveRepositoryMergeSettings
>;
export function readyPolicy(policy: MergeSettings["readyForReview"]) {
  return {
    mode: policy?.mode ?? "green_and_quiet",
    minutes: policy?.mode === "green_and_quiet" ? (policy.quiet_minutes ?? 10) : 10,
  };
}

export function readyAfter(
  preference: ReturnType<typeof readyPolicy>,
  green: boolean,
  last: number,
) {
  if (preference.mode === "checks_passed") return 0;
  if (preference.mode === "never" || !green) return Infinity;
  return last + preference.minutes * 60000;
}

export async function waitForReady(
  store: Db,
  itemId: string,
  published: MergePublication,
  now: number,
  app: string | null,
  settings: () => Promise<MergeSettings>,
  fix: (checks: FailedCiCheck[], url: string | null) => Promise<MergeStep | null>,
  rebase: () => Promise<MergeStep | null>,
): Promise<MergeStep | null> {
  const { host, change, head, signal } = published;
  const pull = await store.run((q) => pullDraftSteps(q, itemId));
  if (!pull || pull.pullNumber !== change.number) return null;
  const call = { signal };
  const current = readyValue(await host.changes.read(change, call));
  if (!current || current.state !== "open" || current.head.commit !== head) return null;
  const wait = (message: string, at = now + 60000): MergeStep => ({
    kind: "wait",
    reason: "review",
    message,
    recheckAt: at,
    head,
  });
  const manual = wait("Waiting for someone to mark the pull request ready for review.");
  const unsupported = pull.draft === -1;
  const remember = () => store.transaction((q) => markedReadySteps(q, itemId, change.number, now));
  if (!current.draft && !unsupported) {
    if (pull.readyMarkedAt === null) await remember();
    return null;
  }
  if (pull.readyMarkedAt !== null || pull.draft === 0) return manual;
  const config = await settings();
  const preference = readyPolicy(config.readyForReview);
  if (preference.mode === "never")
    return unsupported
      ? wait("This repository has no drafts. Merge the pull request manually.")
      : manual;
  if (preference.mode === "green_and_quiet") {
    const read = await host.state(change, head, call);
    if (read.outcome !== "ready" || read.state.change.head.commit !== head)
      return wait("Waiting for the current pull request checks.");
    /* Why: A code host may start no CI on a change that conflicts, so waiting for it would never end. */
    if (read.state.merges.known && read.state.merges.value === "conflict")
      return (
        (await rebase()) ?? wait("The pull request conflicts with main, so its CI does not start.")
      );
    const ci = judgeChangeCi(read.state, now);
    if (ci.state === "failed") {
      const failure = await readChangeCi(host, change, head, now, call);
      const fixing =
        failure.ci.state === "failed" && (await fix(failure.ci.failedChecks, current.url));
      if (fixing) return fixing;
      return {
        kind: "wait",
        reason: "ci",
        message: "CI failed on the draft.",
        recheckAt: now + 60000,
      };
    }
    if (ci.state !== "green") return wait("Waiting for green CI before requesting review.");
    const last = await lastReviewActivity(
      host,
      change,
      call,
      app,
      config,
      Math.max(current.createdAt, read.state.headPushedAt ?? 0),
    );
    const at = readyAfter(preference, true, last);
    if (at > now) return wait("Waiting for the quiet period after the latest push or comment.", at);
  }
  if (!unsupported) {
    await published.authorize?.();
    await store.transaction(mayGoOn(itemId, { at: "pull", head }));
    const result = readyValue(await host.changes.markReady(change, call));
    if (result === "closed") return { kind: "obsolete" };
    const updated = readyValue(await host.changes.read(change, call));
    if (!updated || updated.draft || updated.state !== "open" || updated.head.commit !== head)
      return wait("Confirming the pull request is ready.");
  }
  await remember();
  return null;
}

export async function lastReviewActivity(
  host: MergePublication["host"],
  change: MergePublication["change"],
  call: import("../plugins").HostCall,
  app: string | null,
  config: { ignoreCommentBots: readonly string[]; reviewApps: readonly string[] },
  pushed: number,
) {
  const slug = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "");
  const excluded = new Set(config.ignoreCommentBots.map(slug));
  const included = new Set(config.reviewApps.map(slug));
  const comments = readyValue(await host.changes.comments(change, call));
  let last = pushed;
  for (const comment of comments) {
    const author = comment.author?.login ?? null;
    if (
      isPawsComment({ author, body: comment.body }, app) ||
      (comment.author?.bot && author && (excluded.has(slug(author)) || !included.has(slug(author))))
    )
      continue;
    last = Math.max(last, comment.createdAt);
  }
  return last;
}
