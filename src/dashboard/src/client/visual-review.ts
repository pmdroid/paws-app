import type {
  ItemState,
  StatusApprovalItem,
  StatusItem,
  StatusQuestion,
  StatusEvidence,
  StatusVisualReview,
  StatusVisualReviewCarry,
} from "../contract";
import { ago, esc, linkButtons, safeHref } from "./format";
import { evidenceFileUrl, evidencePageHref, evidenceVersions, thumbnailMedia } from "./evidence";
import { linkAskDraft, linkAskMessage, linkAskPending, rememberLinkAskTarget } from "./link-ask";
import { drawnMarkCount, drawnStrokes, strokesOverlay } from "./review-marks";
import { statusGlyph } from "./ui/design-markup";

type ReviewFiles = {
  generatedAt: string;
  evidence?: readonly StatusEvidence[];
};
type ReviewSource = ReviewFiles & { questions: readonly StatusQuestion[] };

const STATE_GLYPH: Record<StatusVisualReview["state"], [ItemState, string]> = {
  waiting: ["awaiting_input", "Waiting"],
  accepted: ["merged", "Accepted"],
  changes_requested: ["needs_human", "Changes requested"],
  stale: ["stopped", "Superseded by new commits"],
};

const EVIDENCE_STATE: Record<StatusVisualReview["state"], string> = {
  waiting: "Sent for review",
  accepted: "Accepted",
  changes_requested: "Superseded",
  stale: "Superseded",
};

function carriedInFull(review: StatusVisualReview): boolean {
  const carried = review.carried ?? [];
  return (
    carried.length > 0 &&
    review.evidenceIds.every((id) => carried.some((entry) => entry.evidenceId === id))
  );
}

function carriedFrom(review: StatusVisualReview) {
  return (review.carried ?? []).reduce<StatusVisualReviewCarry | null>(
    (latest, entry) => (latest === null || entry.approvedAt > latest.approvedAt ? entry : latest),
    null,
  );
}

export function waitingVisualReview(item: StatusItem | undefined): StatusVisualReview | undefined {
  const review = item?.visualReviews?.at(-1);
  return review?.state === "waiting" && item?.state === "awaiting_input" ? review : undefined;
}

export function visualReviewAsk(
  data: ReviewSource,
  item: StatusItem,
): { question: StatusQuestion; review: StatusVisualReview } | undefined {
  const review = item.visualReviews?.at(-1);
  const question = data.questions.find(
    (entry) => entry.id === review?.questionId && entry.linkAsk?.kind === "screenshots",
  );
  return question && review ? { question, review } : undefined;
}

export function visualReviewSection(
  data: ReviewSource,
  item: StatusItem,
  engineUrl: string | null,
  stopItemId?: string,
): string {
  const reviews = item.visualReviews ?? [];
  const last = reviews.at(-1);
  if (!last) return "";
  const ask = visualReviewAsk(data, item);
  if (ask) {
    rememberLinkAskTarget(ask.question);
    return askCard(
      data,
      {
        itemId: item.id,
        owner: item.owner ?? null,
        reviews,
        review: ask.review,
        mayAnswer: true,
        ...(stopItemId ? { stopItemId } : {}),
      },
      engineUrl,
    );
  }
  const waiting = waitingVisualReview(item);
  const links = data.questions.find((question) => question.id === waiting?.questionId)?.links;
  const summary = waiting
    ? `<div class="visual-review-summary"><h3>Waiting for ${esc(item.owner ?? "the person who started this work")} or a workspace admin · round ${waiting.round}</h3>${links?.length ? `<div class="row">${linkButtons(links)}</div>` : ""}${waiting.approval ? "" : `<div id="review-draw" data-question="${esc(waiting.questionId)}" hidden></div>`}</div>`
    : last.state === "accepted" && carriedInFull(last)
      ? carriedSummary(data, reviews, last)
      : last.state === "accepted"
        ? `<div class="visual-review-summary"><h3>Accepted by ${esc(last.answeredBy ?? "a reviewer")}${last.answeredAt ? ` · ${esc(ago(last.answeredAt, data.generatedAt))}` : ""}</h3><p>The pull request records the ${last.approval ? "approval" : "approved screenshots"}.</p></div>`
        : "";
  return `<section class="visual-review" aria-labelledby="visual-review-heading"><h2 id="visual-review-heading">${last.approval ? "Approvals" : "Visual review"}</h2>${summary}${roundList(data, reviews, engineUrl)}</section>`;
}

export function roundList(
  data: ReviewFiles,
  reviews: readonly StatusVisualReview[],
  engineUrl: string | null,
  openId?: string,
): string {
  const rounds = reviews
    .map((review, index) => {
      const next = reviews.slice(index + 1).find((entry) => entry.checkId === review.checkId);
      return review.questionId === openId ? "" : roundEntry(data, review, next, engineUrl);
    })
    .reverse()
    .join("");
  return `<ol class="visual-review-rounds">${rounds}</ol>`;
}

function carriedSummary(
  data: ReviewSource,
  reviews: readonly StatusVisualReview[],
  review: StatusVisualReview,
): string {
  const from = carriedFrom(review)!;
  const source = reviews.find((entry) => entry.questionId === from.approvalId);
  const similar = review.carried!.some((entry) => entry.match === "similar");
  return `<div class="visual-review-summary"><h3>Carried over from ${esc(from.approvedBy)}'s approval${source ? ` in round ${source.round}` : ""} · ${esc(ago(from.approvedAt, data.generatedAt))}</h3><p>The new screenshots ${similar ? "look the same as" : "are identical to"} the ones ${esc(from.approvedBy)} accepted, so Paws didn't ask again. The pull request names the original approval.</p></div>`;
}

function roundEntry(
  data: ReviewFiles,
  asked: StatusVisualReview,
  next: StatusVisualReview | undefined,
  engineUrl: string | null,
): string {
  const replaced = asked.approval && asked.state === "waiting" && next;
  const review = replaced ? { ...asked, state: "stale" as const } : asked;
  const full = carriedInFull(review);
  const [state, label] = STATE_GLYPH[review.state];
  const from = carriedFrom(review);
  const who =
    full && from
      ? `<span>${esc(`Approved by ${from.approvedBy}`)} · ${esc(ago(from.approvedAt, data.generatedAt))}</span>`
      : review.answeredBy
        ? `<span>${esc(review.state === "changes_requested" ? `${review.answeredBy} requested changes` : review.answeredBy)}${review.answeredAt ? ` · ${esc(ago(review.answeredAt, data.generatedAt))}` : ""}</span>`
        : sent(data, review);
  const question = review.approval ? `<p>${esc(review.approval.question)}</p>` : "";
  const feedback = review.feedback
    ? `<blockquote class="visual-review-feedback">${esc(review.feedback)}</blockquote>`
    : "";
  const addressed =
    review.state === "changes_requested"
      ? `<p class="muted">${next?.commit ? `Addressed in <span class="mono">${esc(next.commit.slice(0, 7))}</span>, sent as round ${next.round}.` : "The agent is addressing these changes."}</p>`
      : "";
  const shown = review.approval
    ? itemList(data, review, engineUrl, false)
    : screenshotList(data, review, engineUrl);
  return `<li class="visual-review-round"><div class="visual-review-line"><b>${full ? "Carried over" : `Round ${review.round}`}</b>${full ? "" : statusGlyph({ state, label: review.approval && state === "stopped" ? REPLACED : label })}<span>${esc(review.checkId)}</span>${review.commit ? `<span class="evidence-mono">${esc(review.commit.slice(0, 7))}</span>` : ""}${who}</div>${question}${feedback}${addressed}${shown}</li>`;
}

const REPLACED = "Replaced by a newer change";

function sent(data: ReviewFiles, review: StatusVisualReview): string {
  return `<span>Sent ${esc(ago(review.askedAt, data.generatedAt))}</span>`;
}

function screenshotList(
  data: ReviewFiles,
  review: StatusVisualReview,
  engineUrl: string | null,
): string {
  const files = evidenceVersions(
    review.evidenceIds.flatMap((id) => data.evidence?.find((entry) => entry.id === id) ?? []),
  )
    .map(({ latest: entry }) => {
      const carry = review.carried?.find((row) => row.evidenceId === entry.id);
      const standing = carry
        ? `${carry.match === "identical" ? "Unchanged" : "Looks the same"} since ${carry.approvedBy}'s approval`
        : EVIDENCE_STATE[review.state];
      return `<li><a class="evidence-thumb" data-issue-link href="${esc(evidencePageHref(entry.id))}" aria-label="${esc(entry.displayName)}">${thumbnailMedia(entry, engineUrl)}</a><span class="evidence-meta">${esc(entry.displayName)} · ${esc(standing)}</span></li>${markedPicture(review, entry.id, entry.displayName, engineUrl)}`;
    })
    .join("");
  return files ? `<ul class="evidence-more">${files}</ul>` : "";
}

function markedPicture(
  review: StatusVisualReview,
  evidenceId: string,
  name: string,
  engineUrl: string | null,
): string {
  const mark = review.marks?.find((row) => row.evidenceId === evidenceId);
  if (!mark) return "";
  const src = esc(evidenceFileUrl(mark.id, engineUrl));
  const label = esc(`Marked ${name}`);
  return `<li><a class="evidence-thumb" data-issue-link href="${src}" target="_blank" rel="noopener" aria-label="${label}"><img src="${src}" alt="${label}" loading="lazy" decoding="async" class="block h-full w-full object-cover" /></a><span class="evidence-meta">${esc(name)} · Marked by the reviewer</span></li>`;
}

function marksLabel(count: number): string {
  return count === 1 ? "1 mark" : `${count} marks`;
}

function reviewItems(data: ReviewFiles, review: StatusVisualReview): StatusApprovalItem[] {
  if (review.approval) return review.approval.items;
  const carried = new Set((review.carried ?? []).map((entry) => entry.evidenceId));
  const files = review.evidenceIds.flatMap((id) =>
    carried.has(id) ? [] : (data.evidence?.find((entry) => entry.id === id) ?? []),
  );
  return evidenceVersions(files).flatMap(({ latest: { kind, displayName, id } }) =>
    kind === "report" ? [] : [{ kind, title: displayName, evidenceId: id }],
  );
}

/* Security: Titles and texts come from a plugin, so they are only ever shown as escaped text. */
function itemList(
  data: ReviewFiles,
  review: StatusVisualReview,
  engineUrl: string | null,
  draw: boolean,
): string {
  let shot = 0;
  const file = (id: string, title: string): string => {
    const entry = data.evidence?.find((row) => row.id === id);
    if (!entry)
      return `<li><span class="evidence-meta">${esc(title)} · No longer stored</span></li>`;
    const src = esc(evidenceFileUrl(id, engineUrl));
    const video = entry.kind === "video";
    const strokes = draw && !video ? drawnStrokes(review.questionId, id) : [];
    const media = video
      ? `<video src="${src}" preload="none" muted playsinline tabindex="-1" aria-hidden="true"></video><span class="visual-review-play" aria-hidden="true">Play video</span>`
      : `<span class="visual-review-media"><img src="${src}" alt="${esc(title)}" loading="lazy" decoding="async" />${strokesOverlay(strokes)}</span>`;
    const drawing =
      draw && !video
        ? ` data-review-draw="${esc(review.questionId)}" data-review-shot="${shot++}" data-evidence-id="${esc(id)}" data-name="${esc(title)}" data-src="${src}"`
        : "";
    const label = video
      ? `Play ${title}`
      : drawing
        ? `${title}. Open, or draw on it to show what to change`
        : `Open ${title}`;
    return `<li><a class="visual-review-frame" data-issue-link href="${esc(evidencePageHref(id))}"${drawing}${video ? ` data-review-video="${esc(id)}"` : ""} aria-label="${esc(label)}">${media}</a><span class="evidence-meta">${esc(title)}${strokes.length ? ` · <b>${marksLabel(strokes.length)}</b>` : ""}</span></li>${markedPicture(review, id, title, engineUrl)}`;
  };
  const group = (title: string, body: string) =>
    `<li class="visual-review-group"><h3>${esc(title)}</h3>${body}</li>`;
  const items = reviewItems(data, review)
    .map((item) => {
      if (item.kind === "text")
        return group(item.title, `<div class="visual-review-text">${esc(item.text)}</div>`);
      if (item.kind === "preview") {
        const href = item.url ? safeHref(item.url) : null;
        return group(
          item.title,
          href
            ? `<div class="row"><a class="btn compact" href="${esc(href)}" target="_blank" rel="noopener noreferrer">Open live preview</a></div>`
            : `<p class="muted">${review.state === "waiting" ? "The preview has stopped." : "The preview could be opened while this round was open."}</p>`,
        );
      }
      if (item.kind !== "compare") return file(item.evidenceId, item.title);
      const sides = [
        file(item.before, `${item.title}: before`),
        file(item.after, `${item.title}: after`),
        item.difference ? file(item.difference, `${item.title}: differences`) : "",
      ];
      return group(
        item.title,
        `<ul class="visual-review-shots" role="list">${sides.join("")}</ul>`,
      );
    })
    .join("");
  return items ? `<ul class="visual-review-shots" role="list">${items}</ul>` : "";
}

export interface AskedReview {
  itemId: string;
  owner: string | null;
  reviews: readonly StatusVisualReview[];
  review: StatusVisualReview;
  mayAnswer: boolean;
  stopItemId?: string;
}

export function askCard(data: ReviewFiles, asked: AskedReview, engineUrl: string | null): string {
  const { review, reviews, mayAnswer, stopItemId } = asked;
  const { approval } = review;
  const id = review.questionId;
  const commit = (review.commit ?? "").slice(0, 7);
  const code = `<span class="mono">${esc(commit)}</span>`;
  const draw = mayAnswer && (approval?.draw ?? true);
  const shown = reviewItems(data, review).length;
  const lead = approval
    ? `<p class="visual-review-question">${esc(approval.question)}</p>`
    : `<p>Look at the ${shown === 1 ? "changed screen" : `${shown} changed screens`} of ${code}.</p>`;
  const carriedNames = (review.carried ?? []).flatMap(
    (entry) => data.evidence?.find((row) => row.id === entry.evidenceId)?.displayName ?? [],
  );
  const past = reviews.filter((entry) => entry.checkId === review.checkId);
  const earlier = approval
    ? ""
    : past
        .filter((entry) => entry.questionId !== id)
        .map((entry, index, list) => `<li>${earlierRound(entry, list[index + 1] ?? review)}</li>`)
        .reverse()
        .join("");
  const history =
    approval && past.length > 1
      ? `<h3>Earlier rounds</h3>${roundList(data, past, engineUrl, id)}`
      : "";
  const count = drawnMarkCount(id);
  const busy = linkAskPending(id) ? ' disabled=""' : "";
  const owner = asked.owner
    ? `${asked.owner}, who started ${asked.itemId},`
    : "The person who started this work";
  const stop = stopItemId
    ? `<details class="visual-review-stop"><summary class="btn">Stop</summary><p>Stop this item and keep its branch?</p><button class="btn sm" type="button" data-visual-review-stop="${esc(stopItemId)}"${busy}>Confirm stop</button></details>`
    : "";
  const draft = linkAskDraft(id);
  const form = mayAnswer
    ? `<form class="link-ask-form" data-visual-review-ask="${esc(id)}"><label class="field"><span>What to change</span><textarea name="note" rows="3" maxlength="10000">${esc(draft)}</textarea></label><div class="row wrap"><button class="btn primary" type="submit" name="decision" value="approve"${busy}>Approve ${esc(commit)}</button><button class="btn" type="submit" name="decision" value="changes"${busy}>Request changes${count ? ` (${marksLabel(count)})` : ""}</button>${stop}${draft ? `<button class="btn" type="button" data-discard-link-ask="${esc(id)}">Discard draft</button>` : ""}</div><p class="muted" role="status">${esc(linkAskMessage(id))}</p></form>`
    : "";
  const covers = approval
    ? `The approval covers commit ${code} and what this page shows. Any new commit asks again, a rebase too.`
    : `The approval covers commit ${code} and these screenshots. A rebase that keeps the same patch keeps it; any other new commit asks again.`;
  return `<section id="visual-review" class="visual-review visual-review-ask" aria-labelledby="visual-review-heading"><div class="visual-review-line"><h2 id="visual-review-heading">${approval ? "Approval" : "Visual review"}</h2>${statusGlyph({ state: "awaiting_input", label: mayAnswer ? "Needs you" : "Waiting" })}<span>${esc(review.checkId)}</span><span>Round ${review.round}</span><span class="evidence-mono">${esc(commit)}</span>${sent(data, review)}</div>${lead}${draw ? '<p class="muted">Draw on a picture to show what to change.</p>' : ""}${itemList(data, review, engineUrl, draw)}${carriedNames.length ? `<p class="muted">Unchanged since an earlier approval, so not asked again: ${esc(carriedNames.join(", "))}.</p>` : ""}${earlier ? `<ul class="visual-review-earlier" role="list">${earlier}</ul>` : ""}<p class="muted">${esc(owner)} and a workspace admin can answer${mayAnswer ? " here" : ""}.</p>${form}<p class="muted">${covers}</p>${history}</section>`;
}

function earlierRound(review: StatusVisualReview, next: StatusVisualReview): string {
  const commit = review.commit
    ? ` · <span class="mono">${esc(review.commit.slice(0, 7))}</span>`
    : "";
  const marks = review.marks?.length ?? 0;
  const what =
    review.state === "changes_requested"
      ? `Changes requested${review.answeredBy ? ` by ${esc(review.answeredBy)}` : ""}${marks ? ` · ${marksLabel(marks)}` : ""}${next.commit ? `, addressed in <span class="mono">${esc(next.commit.slice(0, 7))}</span>` : ""}`
      : review.state === "accepted"
        ? `Accepted${review.answeredBy ? ` by ${esc(review.answeredBy)}` : ""}`
        : review.state === "stale"
          ? "Superseded by new commits"
          : "Not answered; a new commit asked again";
  return `<b>Round ${review.round}</b>${commit} · ${what}${review.feedback ? `<blockquote class="visual-review-feedback">${esc(review.feedback)}</blockquote>` : ""}`;
}
