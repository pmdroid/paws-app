import type {
  StatusAgentSpend,
  StatusAmount,
  StatusStateCost,
  StatusTimeCost,
  StatusTimeCostItem,
  StatusTimeCostTotals,
  StatusVmUsage,
} from "../contract";
import { durationLabel, esc } from "./format";
import { hoursLabel, stateName } from "./state-times";

/** The `section-toggle` key that keeps the breakdown open across refreshes. */
export const timeCostToggleKey = (itemId: string) => `time-cost:${itemId}`;

const BREAKDOWN_ID = "issue-time-breakdown";

/** Minutes and hours; seconds below a minute so a short stay never reads as zero. */
export function spanLabel(ms: number): string {
  return ms > 0 && ms < 60_000 ? durationLabel(ms) : hoursLabel(ms);
}

/** Formats micros the way the costs page does; this module stays free of DOM code. */
function money(micros: number, currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    currencyDisplay: currency === "USD" ? "symbol" : "code",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(micros / 1_000_000);
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Amounts per currency, never added across currencies. An estimate says so in words. */
function amountsLabel(amounts: readonly StatusAmount[]): string {
  return amounts
    .map(({ currency, micros, estimatedMicros }) => {
      const value = money(micros, currency);
      if (estimatedMicros === 0) return value;
      if (estimatedMicros >= micros) return `${value} estimated`;
      return `${value}, ${money(estimatedMicros, currency)} of it estimated`;
    })
    .join(" and ");
}

function atLeast(amounts: readonly StatusAmount[]): string {
  return amounts.length ? `At least ${amountsLabel(amounts)}` : "Not reported";
}

export function agentCostLabel(agent: StatusAgentSpend): string {
  switch (agent.status) {
    case "none":
      return "None recorded";
    case "unreported":
      return "Not reported";
    case "partial":
      return `${atLeast(agent.amounts)}; ${agent.unreported} not reported`;
    default:
      return amountsLabel(agent.amounts);
  }
}

export function vmCostLabel(vm: StatusVmUsage): string {
  if (vm.vms === 0) return "No issue VM";
  switch (vm.status) {
    case "none":
      return "Billed as runner time";
    case "unreported":
      return "Not priced";
    case "partial":
      return `${atLeast(vm.amounts)}; ${spanLabel(vm.unpricedMs)} not priced`;
    default:
      return amountsLabel(vm.amounts);
  }
}

export function combinedLabel(totals: StatusTimeCostTotals): string {
  const { agent, vm, combined } = totals;
  if (agent.status === "none" && (vm.vms === 0 || vm.status === "none")) return "None recorded";
  if (!combined.amounts.length) return "Not reported";
  return combined.complete ? amountsLabel(combined.amounts) : atLeast(combined.amounts);
}

function elapsedLabel(totals: StatusTimeCostTotals): string {
  const { elapsed } = totals;
  if (elapsed === null) return "Not recorded";
  return `${spanLabel(elapsed.ms)}${elapsed.open ? " so far" : ""}`;
}

function turnsLabel(agent: StatusAgentSpend): string {
  if (agent.records === 0) return "None recorded";
  return String(agent.turns);
}

function facts(rows: readonly [string, string][], attrs = ""): string {
  return `<dl class="issue-time-facts"${attrs}>${rows
    .map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`)
    .join("")}</dl>`;
}

function totalsFacts(totals: StatusTimeCostTotals, attrs = ""): string {
  return facts(
    [
      ["Elapsed", elapsedLabel(totals)],
      ["VM runtime", totals.vm.vms === 0 ? "No issue VM" : spanLabel(totals.vm.runtimeMs)],
      ["Agent turns", turnsLabel(totals.agent)],
      ["Agent cost", agentCostLabel(totals.agent)],
      ["Issue VM cost", vmCostLabel(totals.vm)],
      ["Agent + VM", combinedLabel(totals)],
    ],
    attrs,
  );
}

function stateRow(entry: StatusStateCost, elapsedMs: number, priced: boolean): string {
  const name = capital(stateName(entry.state));
  const time = spanLabel(entry.ms);
  const share = elapsedMs > 0 ? Math.round((entry.ms / elapsedMs) * 100) : 0;
  const agent =
    entry.agent.length === 0
      ? entry.agentUnreported
        ? "Not reported"
        : "None recorded"
      : `${amountsLabel(entry.agent)}${entry.agentUnreported ? `; ${entry.agentUnreported} not reported` : ""}`;
  const vmCost = entry.vmMs === 0 ? "None" : priced ? amountsLabel(entry.vm) : "Not priced";
  return `<li data-time-state="${esc(entry.state)}"><div class="issue-time-state-head"><span class="issue-time-state-name">${esc(name)}${entry.entries > 1 ? ` <span class="issue-time-muted">${entry.entries} times</span>` : ""}</span><span class="tabular-nums">${esc(time)}</span></div><meter min="0" max="${Math.max(elapsedMs, 1)}" value="${entry.ms}" aria-label="${esc(`${name}: ${time}, ${share}% of elapsed time`)}"></meter>${facts(
    [
      ["VM time", entry.vmMs === 0 ? "None" : spanLabel(entry.vmMs)],
      ["Turns", String(entry.turns)],
      ["Agent cost", agent],
      ["VM cost", vmCost],
    ],
    ' class="issue-time-state-facts"',
  )}</li>`;
}

function itemLine(item: StatusTimeCostItem): string {
  return `<li data-time-item="${esc(item.workItemId)}"><div class="issue-time-state-head"><span class="issue-time-state-name"><span class="lin-id">${esc(item.key)}</span> ${esc(item.title)}</span></div>${totalsFacts(item.totals)}</li>`;
}

function breakdown(model: StatusTimeCost, item: StatusTimeCostItem): string {
  const elapsedMs = item.totals.elapsed?.ms ?? 0;
  const priced = item.states.some((entry) => entry.vm.length > 0);
  const earlier = model.items.filter((entry) => entry.role === "earlier").length;
  const siblings = model.items.filter((entry) => entry.role === "sibling");
  const notes = [
    earlier
      ? `By state for the current session. The summary includes ${earlier} earlier ${earlier === 1 ? "session" : "sessions"}.`
      : "",
    item.intervalsOmitted
      ? `${item.intervalsOmitted} older state changes are counted but not listed.`
      : "",
    priced ? "VM cost per state is estimated from VM rates." : "",
    model.ledgerThrough
      ? `VM charges come from the cost ledger through ${model.ledgerThrough}; later VM time is estimated.`
      : "",
    item.totals.runner.status === "reported"
      ? `Runner share ${amountsLabel(item.totals.runner.amounts)}, not included in Agent + VM.`
      : "",
  ].filter(Boolean);
  const group =
    model.group && siblings.length
      ? `<h3>Delegated together</h3><p class="issue-time-muted">Totals count shared time and records once.</p>${totalsFacts(model.group, ' data-time-scope="group"')}<ol class="issue-time-items" aria-label="Items delegated together">${siblings.map(itemLine).join("")}</ol>`
      : "";
  return `<div id="${BREAKDOWN_ID}" class="issue-time-breakdown"><ol class="issue-time-states" aria-label="Time and cost by state">${item.states
    .map((entry) => stateRow(entry, elapsedMs, priced))
    .join(
      "",
    )}</ol><div class="issue-time-total"><span>Total</span><span class="tabular-nums">${esc(elapsedLabel(item.totals))}</span></div>${notes
    .map((note) => `<p class="issue-time-muted">${esc(note)}</p>`)
    .join("")}${group}</div>`;
}

/**
 * The issue page's time and cost summary from the server's read model: the compact figures in
 * both views and, in Detailed, a disclosure with the per-state breakdown. Empty without a model,
 * so the page falls back to its older cost line.
 */
export function issueTimeCost(
  model: StatusTimeCost | undefined,
  options: { detailed: boolean; open: boolean; itemId: string },
): string {
  if (model === undefined) return "";
  const item = model.items.find((entry) => entry.role === "issue");
  const summary = totalsFacts(model.issue, ' data-time-scope="issue" aria-label="Time and cost"');
  const group =
    model.group && !options.detailed
      ? `<p class="issue-time-muted" data-time-scope="group">With items delegated together: ${esc(elapsedLabel(model.group))}, Agent + VM ${esc(combinedLabel(model.group))}</p>`
      : "";
  if (!options.detailed || item === undefined || item.states.length === 0)
    return `<div class="issue-time-cost">${summary}${group}</div>`;
  const { open } = options;
  const toggle = `<button class="closeout-disclosure" type="button" data-action="section-toggle" data-item="${esc(timeCostToggleKey(options.itemId))}" data-attempt="1" data-open="${open}" aria-expanded="${open}"${open ? ` aria-controls="${BREAKDOWN_ID}"` : ""}>Time and cost by state</button>`;
  return `<div class="issue-time-cost">${summary}${toggle}${open ? breakdown(model, item) : ""}</div>`;
}
