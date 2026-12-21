import type {
  StatusAgentSpend,
  StatusAmount,
  StatusIssueVm,
  StatusStateCost,
  StatusTimeCost,
  StatusTimeCostTotals,
  StatusVmRate,
  StatusVmUsage,
} from "../contract";
import { esc } from "./format";
import type { IssueVmSetupView, IssueVmStep } from "./issue-vm-setup";
import { stateName } from "./state-times";

/**
 * The `section-toggle` key that keeps the time and cost meter open or closed across refreshes.
 * Each view keeps its own choice: Simple starts closed, Detailed starts open.
 */
export const timeCostToggleKey = (itemId: string, view: "simple" | "detailed") =>
  `time-cost:${view}:${itemId}`;

const MICRO = 1_000_000;
const HOUR_MS = 3_600_000;

const pad = (value: number) => String(value).padStart(2, "0");

/** "42s", "4m 12s" or "2h 05m"; a stay under a second never reads as zero. */
export function meterDuration(ms: number): string {
  if (ms > 0 && ms < 1000) return "<1s";
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${pad(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}

/**
 * Micros as money. `precise` keeps sub-cent VM amounts readable: four decimals unless the
 * amount is whole cents.
 */
function money(micros: number, currency: string, precise = false): string {
  const digits = precise && micros % 10_000 !== 0 ? 4 : 2;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    currencyDisplay: currency === "USD" ? "symbol" : "code",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(micros / MICRO);
}

/** Amounts per currency, never added across currencies. */
function amountsLabel(amounts: readonly StatusAmount[], precise = false): string {
  return amounts.map(({ currency, micros }) => money(micros, currency, precise)).join(" and ");
}

const estimated = (amounts: readonly StatusAmount[]) =>
  amounts.some((amount) => amount.estimatedMicros > 0);

function lowerBound(amounts: readonly StatusAmount[], precise = false): string {
  return amounts.length ? `At least ${amountsLabel(amounts, precise)}` : "Not reported";
}

function agentCost(agent: StatusAgentSpend): string {
  switch (agent.status) {
    case "none":
      return "None recorded";
    case "unreported":
      return "Not reported";
    case "partial":
      return lowerBound(agent.amounts);
    default:
      return amountsLabel(agent.amounts);
  }
}

function vmCost(vm: StatusVmUsage): string {
  if (vm.vms === 0) return "No issue VM";
  switch (vm.status) {
    case "none":
      return "Runner time";
    case "unreported":
      return "Not priced";
    case "partial":
      return lowerBound(vm.amounts, true);
    default:
      return amountsLabel(vm.amounts, true);
  }
}

function totalCost({ agent, vm, combined }: StatusTimeCostTotals): string {
  if (agent.status === "none" && (vm.vms === 0 || vm.status === "none")) return "None recorded";
  if (!combined.amounts.length) return "Not reported";
  return combined.complete
    ? amountsLabel(combined.amounts, true)
    : lowerBound(combined.amounts, true);
}

function metric(label: string, value: string, extra = "", cls = ""): string {
  return `<span${cls ? ` class="${cls}"` : ""}>${esc(label)}<b>${esc(value)}${extra}</b></span>`;
}

function summaryMetrics(totals: StatusTimeCostTotals): string {
  const { elapsed, agent, vm } = totals;
  const open = elapsed?.open ? '<span class="sr-only"> so far</span>' : "";
  return [
    metric("Total time", elapsed === null ? "Not recorded" : meterDuration(elapsed.ms), open),
    metric("VM runtime", vm.vms === 0 ? "No issue VM" : meterDuration(vm.runtimeMs)),
    metric("Agent turns", agent.records === 0 ? "None recorded" : String(agent.turns)),
    metric("Agent cost", agentCost(agent)),
    metric("VM cost", vmCost(vm)),
    metric("Total cost", totalCost(totals), "", "total"),
  ].join("");
}

/** One table row: the seven cells of the mock's grid. */
interface MeterRow {
  name: string;
  /** Muted words after the name, such as how often the state was entered. */
  note: string;
  ms: number;
  vmMs: number;
  agent: string;
  vm: string;
  turns: number;
  /** Nobody worked during it: the bar is drawn in the wait colour. */
  wait: boolean;
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function stateRow(entry: StatusStateCost, priced: boolean): MeterRow {
  const agent =
    entry.agent.length === 0
      ? entry.agentUnreported
        ? "Not reported"
        : "None"
      : entry.agentUnreported
        ? lowerBound(entry.agent)
        : amountsLabel(entry.agent);
  return {
    name: capital(stateName(entry.state)),
    note: entry.entries > 1 ? `${entry.entries} times` : "",
    ms: entry.ms,
    vmMs: entry.vmMs,
    agent,
    vm:
      entry.vmMs === 0
        ? "None"
        : priced && entry.vm.length
          ? amountsLabel(entry.vm, true)
          : "Not priced",
    turns: entry.turns,
    wait: entry.turns === 0,
  };
}

type VmRowName =
  | "Waiting for VM"
  | "Provisioning"
  | "Installing packages"
  | "Runner setup"
  | "Scheduler wait"
  | "Agent startup";

const VM_ROWS: readonly VmRowName[] = [
  "Waiting for VM",
  "Provisioning",
  "Installing packages",
  "Runner setup",
  "Scheduler wait",
  "Agent startup",
];

/**
 * Which meter row a recorded setup step's time belongs to. A step's time runs from it to the
 * next recorded step, so a finished "Runner online" step is the wait for the scheduler, while a
 * current one is still the runner connecting.
 */
function vmRowOf(step: IssueVmStep, phase: StatusIssueVm["phase"] | null): VmRowName | null {
  switch (step.id) {
    case "waiting":
      return "Waiting for VM";
    case "requested":
    case "created":
    case "reused":
    case "waking":
      return "Provisioning";
    case "packages":
      return "Installing packages";
    case "runner_install":
      return "Runner setup";
    case "runner_online":
      return step.state === "current" ? "Runner setup" : "Scheduler wait";
    case "agent":
      return step.state !== "current"
        ? null
        : phase === "online"
          ? "Scheduler wait"
          : "Agent startup";
    default:
      return null;
  }
}

/** The rate the meter can price a setup row at: only when Paws priced the VM at one rate. */
function oneRate(vm: StatusVmUsage): StatusVmRate | null {
  return vm.rates?.length === 1 ? vm.rates[0]! : null;
}

function vmSetupRows(
  setup: IssueVmSetupView,
  phase: StatusIssueVm["phase"] | null,
  vm: StatusVmUsage,
): MeterRow[] {
  const latest = setup.attempts.at(-1);
  const time = new Map<VmRowName, number>();
  for (const step of latest?.steps ?? []) {
    const row = vmRowOf(step, phase);
    if (row !== null && step.ms !== null) time.set(row, (time.get(row) ?? 0) + step.ms);
  }
  const rate = oneRate(vm);
  return VM_ROWS.map((name): MeterRow => {
    const ms = time.get(name) ?? 0;
    // Before the VM exists there is no VM runtime to charge.
    const vmMs = name === "Waiting for VM" || name === "Provisioning" ? 0 : ms;
    return {
      name,
      note: "",
      ms,
      vmMs,
      agent: "None",
      vm:
        vmMs === 0
          ? "None"
          : rate === null
            ? "Not priced"
            : money(Math.round((vmMs / HOUR_MS) * rate.hourlyMicros), rate.currency, true),
      turns: 0,
      wait: name === "Waiting for VM",
    };
  });
}

function rowHtml(row: MeterRow, total: number, key: string): string {
  const time = meterDuration(row.ms);
  const share = total > 0 ? Math.round((row.ms / total) * 100) : 0;
  return `<div class="issue-meter-data" role="row" data-time-row="${esc(key)}"><span role="cell">${esc(row.name)}${row.note ? ` <small>${esc(row.note)}</small>` : ""}</span><span role="cell"><meter class="issue-meter-scale${row.wait ? " issue-meter-wait" : ""}" min="0" max="${Math.max(total, 1)}" value="${row.ms}" aria-label="${esc(`${row.name}: ${time}, ${share}% of the time shown`)}"></meter></span><strong role="cell">${esc(time)}</strong><span role="cell">${esc(meterDuration(row.vmMs))}</span><span role="cell">${esc(row.agent)}</span><span role="cell">${esc(row.vm)}</span><span role="cell">${row.turns}</span></div>`;
}

const COLUMNS = `<div class="issue-meter-data issue-meter-columns" role="row"><span role="columnheader">State</span><span role="columnheader"><span class="sr-only">Share of the time shown</span></span><span role="columnheader">Time</span><span role="columnheader">VM time</span><span role="columnheader">Agent cost</span><span role="columnheader">VM cost</span><span role="columnheader">Turns</span></div>`;

function rateLabel(rates: readonly StatusVmRate[]): string {
  return rates
    .map(({ currency, hourlyMicros }) => `${money(hourlyMicros, currency, true)}/hour`)
    .join(" or ");
}

/** What the figures are: how VM cost is priced and what Total cost leaves out. */
function billNote(model: StatusTimeCost, totals: StatusTimeCostTotals): string {
  const { vm, agent, runner } = totals;
  const rates = vm.rates ?? [];
  const at = rates.length ? ` at ${rateLabel(rates)} of runtime` : "";
  const ledger = vm.amounts.some((amount) => amount.micros > amount.estimatedMicros);
  const parts: string[] = [];
  if (vm.vms > 0) {
    if (ledger && model.ledgerThrough)
      parts.push(
        estimated(vm.amounts)
          ? `VM cost comes from the cost ledger through ${model.ledgerThrough}, then is estimated${at}.`
          : `VM cost comes from the cost ledger through ${model.ledgerThrough}.`,
      );
    else if (estimated(vm.amounts)) parts.push(`Estimated VM cost${at}.`);
    if (vm.unpricedMs > 0)
      parts.push(`${meterDuration(vm.unpricedMs)} of VM runtime has no price.`);
    if (vm.status === "none")
      parts.push("This issue VM runs on a host runner, billed as runner time.");
  }
  if (estimated(agent.amounts))
    parts.push(
      agent.amounts.every((amount) => amount.estimatedMicros >= amount.micros)
        ? "Agent cost is estimated from model prices."
        : "Agent cost is partly estimated from model prices.",
    );
  if (agent.unreported > 0)
    parts.push(
      `${agent.unreported} agent ${agent.unreported === 1 ? "record reports" : "records report"} no cost.`,
    );
  parts.push("Total cost includes agent and issue VM only.");
  if (runner.status === "reported" && runner.amounts.length)
    parts.push(`The runner share, ${amountsLabel(runner.amounts)}, is not included.`);
  return parts.join(" ");
}

/** What the table covers, when that is not simply this issue's one session. */
function caption(model: StatusTimeCost, omitted: number, setup: boolean): string {
  const earlier = model.items.filter((entry) => entry.role === "earlier").length;
  const siblings = model.items.filter((entry) => entry.role === "sibling");
  const parts: string[] = [];
  if (setup) parts.push("The table shows issue VM setup. The agent has not started yet.");
  else if (earlier)
    parts.push(
      `The totals include ${earlier} earlier ${earlier === 1 ? "session" : "sessions"}; the table shows the current session.`,
    );
  if (omitted) parts.push(`${omitted} older state changes are counted but not listed.`);
  if (model.group && siblings.length)
    parts.push(
      `With ${siblings.map((entry) => entry.key).join(", ")}, delegated together: total time ${
        model.group.elapsed ? meterDuration(model.group.elapsed.ms) : "not recorded"
      }, total cost ${totalCost(model.group).replace(/^At least/, "at least")}. Shared time and records count once.`,
    );
  return parts.join(" ");
}

/**
 * The issue page's time and cost meter from the server's read model: six figures in a
 * disclosure's summary and, opened, the time, VM time, costs and turns of each state, or of
 * each issue VM setup step while the VM is still being set up. Simple starts closed and
 * Detailed open. Empty without a model, so the page falls back to its older cost line.
 */
export function issueTimeCost(
  model: StatusTimeCost | undefined,
  options: {
    view: "simple" | "detailed";
    open: boolean;
    itemId: string;
    setup?: { view: IssueVmSetupView | null; phase: StatusIssueVm["phase"] | null };
  },
): string {
  if (model === undefined) return "";
  const totals = model.issue;
  const item = model.items.find((entry) => entry.role === "issue");
  const settingUp = options.setup?.view?.settingUp === true;
  const priced = item?.states.some((entry) => entry.vm.length > 0) ?? false;
  const rows: [string, MeterRow][] =
    settingUp && options.setup?.view
      ? vmSetupRows(options.setup.view, options.setup.phase, totals.vm).map((row) => [
          row.name,
          row,
        ])
      : (item?.states ?? []).map((entry) => [entry.state, stateRow(entry, priced)]);
  const shown = rows.filter(([, row]) => row.ms > 0 || row.turns > 0);
  const total = shown.reduce((sum, [, row]) => sum + row.ms, 0);
  const table = shown.length
    ? `<div class="issue-meter-table" role="table" aria-label="${settingUp ? "Time and cost by setup step" : "Time and cost by state"}">${COLUMNS}${shown
        .map(([key, row]) => rowHtml(row, total, key))
        .join("")}</div>`
    : "";
  const scope = caption(model, settingUp ? 0 : (item?.intervalsOmitted ?? 0), settingUp);
  const { open, view, itemId } = options;
  return `<details class="issue-time-cost issue-meter" data-time-scope="issue"${open ? " open" : ""}><summary data-action="section-toggle" data-item="${esc(timeCostToggleKey(itemId, view))}" data-attempt="1" data-open="${open}">${summaryMetrics(totals)}<span class="issue-meter-label">Time &amp; costs</span></summary>${table}<p class="issue-meter-billnote">${esc(billNote(model, totals))}</p>${scope ? `<p class="issue-meter-caption">${esc(scope)}</p>` : ""}</details>`;
}
