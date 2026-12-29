import { OUTBOX_ACTIVITY } from "../../../core";
import type { StatusDeadDelivery } from "../contract";
import { esc, utcClock } from "./format";

const OBSOLETE = "From an earlier state of this issue. Paws will not retry it.";

const TRACKER = `${OUTBOX_ACTIVITY.target}.`;
const trackerMessage = ({ name }: StatusDeadDelivery) =>
  name.startsWith(TRACKER) ? "Tracker message" : null;

/* Why: Dead outbox rows and dead jobs of one issue, each with a retry unless it is obsolete. A
 * dead delivery to a tracker holds every later update of its session, so the page names it instead of
 * leaving the session quiet.
 */
export function deadDeliveriesSection(
  data: { dead?: readonly StatusDeadDelivery[] },
  itemId: string,
  position: "rail" | "page" = "page",
): string {
  const dead = (data.dead ?? []).filter((entry) => entry.itemId === itemId);
  if (dead.length === 0) return "";
  if (position === "rail") {
    const holds = dead.some((entry) => entry.name.startsWith(TRACKER) && entry.retryable !== false);
    return `<section class="issue-deliveries" id="dead-deliveries" aria-labelledby="dead-heading">
      <h2 id="dead-heading">Delivery</h2>
      ${holds ? "<p>A stopped tracker delivery holds later updates until it is retried.</p>" : ""}
      <ul role="list">${dead.map(delivery).join("")}</ul>
      <p role="status" data-dead-message=""></p>
    </section>`;
  }
  return `<section class="closeout-result blocked dead-deliveries" id="dead-deliveries" aria-labelledby="dead-heading"><div class="min-w-0">
    <h2 id="dead-heading">Stopped after every attempt</h2>
    <p>Paws stopped retrying ${dead.length === 1 ? "this delivery" : "these deliveries"}. A stopped tracker delivery holds the later updates of its session until it is retried.</p>
    <ul class="overview-work" role="list">${dead.map(row).join("")}</ul>
    <p class="muted" role="status" data-dead-message=""></p>
  </div></section>`;
}

function retry(entry: StatusDeadDelivery, label: string): string {
  return entry.retryable === false
    ? `<p class="muted">${esc(OBSOLETE)}</p>`
    : `<button class="btn sm" type="button" data-retry="${esc(entry.target)}" hidden="">${label}</button>`;
}

function delivery(entry: StatusDeadDelivery): string {
  const name =
    entry.kind === "job"
      ? `Job ${entry.name}`
      : entry.name === "webhook.question.opened"
        ? "Question webhook"
        : (trackerMessage(entry) ?? entry.name);
  const attempts = `${entry.attempts} attempt${entry.attempts === 1 ? "" : "s"}`;
  const at = `${entry.kind === "job" ? "Stopped" : "Queued"} at ${utcClock(entry.at)} UTC`;
  return `<li><p>${esc(name)} failed after ${attempts}.</p><details id="delivery-${encodeURIComponent(entry.target)}"><summary>Details</summary><p>${esc(at)}</p>${entry.lastError ? `<p>Last error: ${esc(entry.lastError)}</p>` : ""}</details>${retry(entry, entry.kind === "job" ? "Retry job" : "Retry delivery")}</li>`;
}

function row(entry: StatusDeadDelivery): string {
  const name =
    entry.kind === "outbox"
      ? (trackerMessage(entry) ?? `Delivery ${entry.name}`)
      : `Job ${entry.name}`;
  const facts = `${entry.attempts} attempt${entry.attempts === 1 ? "" : "s"}, ${entry.kind === "job" ? "stopped" : "queued"} at ${utcClock(entry.at)} UTC`;
  return `<li class="overview-row"><div class="overview-copy"><div><b>${esc(name)}</b> <span class="muted">${esc(facts)}</span></div>${entry.lastError ? `<p class="muted">Last error: ${esc(entry.lastError)}</p>` : ""}</div>${retry(entry, "Retry")}</li>`;
}
