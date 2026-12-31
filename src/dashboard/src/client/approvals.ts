import type { StatusApproval, StatusApprovalRow } from "../contract";
import { pageNotice } from "./evidence";
import { esc } from "./format";
import { rememberLinkAskTarget } from "./link-ask";
import { pageHeading, renderPending, type RenderModel } from "./render-model";
import { routeHref } from "./route";
import { compactAge } from "./state-times";
import { gridRow, statusGlyph } from "./ui/design-markup";
import { askCard, roundList } from "./visual-review";

const COLUMNS = ["Question", "Work", "Check", "Round", "Items", "Status", "Age"];

export function renderApprovals(model: RenderModel): string {
  const { route, approvals, approval } = model;
  if (route.view !== "approvals") return renderPending(model);
  if (route.id === null)
    return approvals ? list(approvals.approvals, approvals.generatedAt) : renderPending(model);
  if (approval?.approval.questionId === route.id)
    return detail(approval.approval, approval.generatedAt, model.engineUrl);
  if (model.missingApproval === route.id)
    return pageNotice(
      "You don't have access to this request",
      "It may be gone, or its work belongs to a project that you can't see.",
      `<a class="btn" href="${esc(routeHref({ view: "approvals", id: null }))}">All approvals</a>`,
    );
  return renderPending(model);
}

function list(rows: readonly StatusApprovalRow[], generatedAt: string): string {
  if (rows.length === 0)
    return `${pageHeading("approvals")}<p class="evidence-note">No open requests. A check that needs a person's approval shows up here.</p>`;
  const row = (cells: string[], props: object, role: string) =>
    gridRow(
      { className: "approval-row", role: "row", ...props },
      cells.map((cell) => `<span role="${role}">${cell}</span>`).join(""),
    );
  const body = rows.map((entry) =>
    row(
      [
        `<a data-issue-link href="${esc(routeHref({ view: "approvals", id: entry.questionId }))}" title="${esc(entry.question)}">${esc(entry.question)}</a>`,
        `<span class="evidence-mono" title="${esc(entry.title)}">${esc(entry.itemId)}</span>`,
        esc(entry.checkId),
        String(entry.round),
        String(entry.items),
        entry.mayAnswer
          ? statusGlyph({ state: "awaiting_input", label: "Needs you" })
          : statusGlyph({ state: "queued", label: `Waiting for ${entry.owner ?? "an admin"}` }),
        `<time datetime="${esc(entry.askedAt)}">${esc(compactAge(Date.parse(generatedAt) - Date.parse(entry.askedAt)))}</time>`,
      ],
      {},
      "cell",
    ),
  );
  return `${pageHeading("approvals")}<div role="table" aria-label="Open approvals">${row(COLUMNS, { columnHead: true }, "columnheader")}${body.join("")}</div>`;
}

function detail(approval: StatusApproval, generatedAt: string, engineUrl: string | null): string {
  const { questionId, itemId, reviews, evidence, open } = approval;
  const at = reviews.findIndex((entry) => entry.questionId === questionId);
  const review = reviews[at]!;
  const data = { generatedAt, evidence };
  const work = `<h1 class="approval-work"><a class="evidence-mono" data-issue-link href="${esc(routeHref({ view: "issues", id: itemId }))}">${esc(itemId)}</a> ${approval.title === itemId ? "" : esc(approval.title)}</h1>`;
  if (open) {
    rememberLinkAskTarget({
      id: questionId,
      itemId,
      head: review.commit ?? "",
      kind: "screenshots",
    });
    return `<div class="approval-page">${work}${askCard(data, { ...approval, review }, engineUrl)}</div>`;
  }
  const answered = review.state === "accepted" || review.state === "changes_requested";
  const later = reviews.slice(at + 1).at(-1);
  const why = answered
    ? `${review.answeredBy ?? "Someone"} already answered this request.`
    : later
      ? "A newer change replaced this request."
      : "This request was closed without an answer.";
  const next = later
    ? ` <a data-issue-link href="${esc(routeHref({ view: "approvals", id: later.questionId }))}">Open round ${later.round}</a>`
    : "";
  const rounds = reviews.map((entry) =>
    entry === review && !answered ? { ...entry, state: "stale" as const } : entry,
  );
  return `<div class="approval-page">${work}<section class="visual-review" aria-label="Request"><p role="status">${esc(why)} It can't be answered again.${next}</p>${roundList(data, rounds, engineUrl, later?.questionId)}</section></div>`;
}
