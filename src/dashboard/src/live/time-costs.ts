import { isTerminalWorkItemState, type WorkItemState } from "../../../core";
import type {
  ItemAgentUsageRow,
  ItemInfraCostRow,
  ItemIssueVmRuntime,
  WorkItemEventRow,
} from "../../../db";
import type {
  AmountStatus,
  StatusAgentSpend,
  StatusAmount,
  StatusElapsed,
  StatusRunnerCharge,
  StatusStateCost,
  StatusStateInterval,
  StatusTimeCost,
  StatusTimeCostItem,
  StatusTimeCostTotals,
  StatusVmUsage,
} from "../contract";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MICRO = 1_000_000;
/** The newest state intervals each item lists. Per-state totals read every one. */
export const TIME_COST_INTERVAL_LIMIT = 200;

/** One work item in scope, already authorized for the reader. */
export interface TimeCostSubject {
  workItemId: string;
  role: StatusTimeCostItem["role"];
  key: string;
  title: string;
  state: WorkItemState;
  createdAt: number;
  /** Its `work_item_event` rows, oldest first. */
  events: readonly Pick<
    WorkItemEventRow,
    "at" | "fromState" | "toState" | "event" | "kind" | "reason"
  >[];
}

export interface TimeCostRecords {
  agent: readonly ItemAgentUsageRow[];
  vms: readonly ItemIssueVmRuntime[];
  ledger: readonly ItemInfraCostRow[];
  /** Days the infra cost ledger has written. */
  ledgerDays: readonly string[];
}

/** The hourly USD rate of one awake interval, null when Paws can't price it. */
export type VmRate = (
  vm: ItemIssueVmRuntime,
  interval: ItemIssueVmRuntime["awake"][number],
) => number | null;

type Span = { start: number; end: number };

type Segment = {
  state: WorkItemState;
  start: number;
  end: number;
  open: boolean;
  entry: number;
  event: string | null;
  kind: StatusStateInterval["kind"];
  reason: string | null;
};

type Piece = Span & { vmId: string; itemId: string; rate: number | null; host: boolean };

const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const iso = (at: number) => new Date(at).toISOString();

/** Splits an item's life into stays in each state; a state entered twice gets two. */
function segmentsOf(subject: TimeCostSubject, now: number): { segments: Segment[]; end: number } {
  const segments: Segment[] = [];
  const entries = new Map<WorkItemState, number>();
  let state = (subject.events[0]?.fromState ?? subject.state) as WorkItemState;
  let entered: Pick<Segment, "event" | "kind" | "reason"> = {
    event: null,
    kind: null,
    reason: null,
  };
  let cursor = subject.createdAt;
  const push = (end: number, open: boolean) => {
    const entry = (entries.get(state) ?? 0) + 1;
    entries.set(state, entry);
    segments.push({ state, start: cursor, end, open, entry, ...entered });
  };
  for (const change of subject.events) {
    if (change.at > cursor) {
      push(change.at, false);
      cursor = change.at;
    }
    state = change.toState as WorkItemState;
    entered = {
      event: change.event,
      kind:
        change.kind === "transition" || change.kind === "restart" || change.kind === "ask"
          ? change.kind
          : null,
      reason: change.reason,
    };
  }
  if (isTerminalWorkItemState(state)) {
    push(cursor, false);
    return { segments, end: cursor };
  }
  const end = Math.max(cursor, now);
  push(end, true);
  return { segments, end };
}

function union(spans: readonly Span[]): Span[] {
  const sorted = spans.filter((span) => span.end > span.start).sort((a, b) => a.start - b.start);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}

const length = (spans: readonly Span[]) => spans.reduce((sum, s) => sum + s.end - s.start, 0);

function overlap(spans: readonly Span[], from: number, to: number): number {
  let ms = 0;
  for (const span of spans) ms += Math.max(0, Math.min(span.end, to) - Math.max(span.start, from));
  return ms;
}

/** Each awake interval, cut at UTC midnights so ledger days can replace estimates. */
function piecesOf(vm: ItemIssueVmRuntime, now: number, rate: VmRate): Piece[] {
  const pieces: Piece[] = [];
  const live = vm.state === "awake" || vm.state === "deleting";
  for (const interval of vm.awake) {
    const end =
      interval.endedAt ?? (live ? now : Math.max(interval.startedAt, vm.deletedAt ?? vm.stateAt));
    const hourly = rate(vm, interval);
    let start = interval.startedAt;
    while (start < end) {
      const midnight = (Math.floor(start / DAY_MS) + 1) * DAY_MS;
      const stop = Math.min(end, midnight);
      pieces.push({
        start,
        end: stop,
        vmId: vm.id,
        itemId: vm.itemId,
        rate: hourly,
        host: vm.provider === "host",
      });
      start = stop;
    }
  }
  return pieces;
}

const estimate = (ms: number, rate: number) => Math.round((ms / HOUR_MS) * rate * MICRO);

function addAmount(amounts: Map<string, StatusAmount>, currency: string, micros: number, est = 0) {
  const entry = amounts.get(currency) ?? { currency, micros: 0, estimatedMicros: 0 };
  entry.micros += micros;
  entry.estimatedMicros += est;
  amounts.set(currency, entry);
}

const sorted = (amounts: Map<string, StatusAmount>) =>
  [...amounts.values()].sort((a, b) => a.currency.localeCompare(b.currency));

type AgentAmount = { currency: string; micros: number; estimated: boolean } | null;

function agentAmount(row: ItemAgentUsageRow): AgentAmount {
  if (row.costMicros !== null && row.currency !== null)
    return { currency: row.currency, micros: row.costMicros, estimated: false };
  if (row.costMicros === null && row.estimable && row.estimateMicros !== null)
    return { currency: "USD", micros: row.estimateMicros, estimated: true };
  return null;
}

function statusOf(records: number, unknown: number, estimated: boolean): AmountStatus {
  if (records === 0) return "none";
  if (unknown >= records) return "unreported";
  if (unknown > 0) return "partial";
  return estimated ? "estimated" : "reported";
}

/** Distinct turns, each counted at its first usage record. */
function firstTurns(rows: readonly ItemAgentUsageRow[]): ItemAgentUsageRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => row.turn && !seen.has(row.commandId) && seen.add(row.commandId));
}

function agentSpend(rows: readonly ItemAgentUsageRow[]): StatusAgentSpend {
  const amounts = new Map<string, StatusAmount>();
  let unreported = 0;
  let estimated = false;
  for (const row of rows) {
    const amount = agentAmount(row);
    if (amount === null) unreported += 1;
    else {
      addAmount(amounts, amount.currency, amount.micros, amount.estimated ? amount.micros : 0);
      estimated ||= amount.estimated;
    }
  }
  return {
    turns: firstTurns(rows).length,
    records: rows.length,
    unreported,
    amounts: sorted(amounts),
    status: statusOf(rows.length, unreported, estimated),
  };
}

function vmUsage(
  vms: readonly ItemIssueVmRuntime[],
  pieces: readonly Piece[],
  ledger: readonly ItemInfraCostRow[],
  ledgerDays: ReadonlySet<string>,
): StatusVmUsage {
  const amounts = new Map<string, StatusAmount>();
  const vmIds = new Set(vms.map((vm) => vm.id));
  for (const row of ledger)
    if (row.kind === "issue_vm" && vmIds.has(row.sourceId))
      addAmount(amounts, row.currency, row.micros);
  let unpricedMs = 0;
  let pricedMs = 0;
  let estimated = false;
  const rates = new Set<number>();
  for (const piece of pieces) {
    const ms = piece.end - piece.start;
    if (piece.host) continue;
    if (piece.rate === null) {
      unpricedMs += ms;
      continue;
    }
    pricedMs += ms;
    if (ms > 0) rates.add(Math.round(piece.rate * MICRO));
    if (ledgerDays.has(day(piece.start))) continue;
    const micros = estimate(ms, piece.rate);
    addAmount(amounts, "USD", micros, micros);
    estimated = true;
  }
  const chargeable = pricedMs + unpricedMs;
  const status: AmountStatus =
    chargeable === 0
      ? amounts.size > 0
        ? "reported"
        : "none"
      : unpricedMs === chargeable && amounts.size === 0
        ? "unreported"
        : unpricedMs > 0
          ? "partial"
          : estimated
            ? "estimated"
            : "reported";
  return {
    runtimeMs: length(union(pieces)),
    vms: vms.length,
    amounts: sorted(amounts),
    unpricedMs,
    status,
    rates: [...rates]
      .sort((a, b) => a - b)
      .map((hourlyMicros) => ({ currency: "USD", hourlyMicros })),
  };
}

function runnerCharge(ledger: readonly ItemInfraCostRow[]): StatusRunnerCharge {
  const amounts = new Map<string, StatusAmount>();
  let ms = 0;
  let rows = 0;
  for (const row of ledger) {
    if (row.kind !== "runner") continue;
    rows += 1;
    ms += row.seconds * 1000;
    addAmount(amounts, row.currency, row.micros);
  }
  return { amounts: sorted(amounts), ms, status: rows === 0 ? "none" : "reported" };
}

function combine(agent: StatusAgentSpend, vm: StatusVmUsage): StatusTimeCostTotals["combined"] {
  const amounts = new Map<string, StatusAmount>();
  for (const amount of [...agent.amounts, ...vm.amounts])
    addAmount(amounts, amount.currency, amount.micros, amount.estimatedMicros);
  const known = (status: AmountStatus) => status !== "partial" && status !== "unreported";
  return { amounts: sorted(amounts), complete: known(agent.status) && known(vm.status) };
}

type Lives = Map<string, { segments: Segment[]; start: number; end: number; open: boolean }>;

function totalsFor(
  ids: ReadonlySet<string>,
  lives: Lives,
  records: TimeCostRecords,
  pieces: readonly Piece[],
  ledgerDays: ReadonlySet<string>,
): StatusTimeCostTotals {
  const scoped = [...ids].flatMap((id) => {
    const life = lives.get(id);
    return life === undefined ? [] : [life];
  });
  const spans = union(scoped.map(({ start, end }) => ({ start, end })));
  const elapsed: StatusElapsed | null =
    scoped.length === 0
      ? null
      : {
          since: iso(Math.min(...scoped.map((life) => life.start))),
          until: iso(Math.max(...scoped.map((life) => life.end))),
          ms: length(spans),
          open: scoped.some((life) => life.open),
        };
  const agent = agentSpend(records.agent.filter((row) => ids.has(row.itemId)));
  const vm = vmUsage(
    records.vms.filter((row) => ids.has(row.itemId)),
    pieces.filter((piece) => ids.has(piece.itemId)),
    records.ledger.filter((row) => ids.has(row.itemId)),
    ledgerDays,
  );
  const runner = runnerCharge(records.ledger.filter((row) => ids.has(row.itemId)));
  return { elapsed, agent, vm, runner, combined: combine(agent, vm) };
}

/** The segment a moment falls in: the last one started by then, else the first. */
function segmentAt(segments: readonly Segment[], at: number): number {
  let found = 0;
  segments.forEach((segment, index) => {
    if (segment.start <= at) found = index;
  });
  return found;
}

/** A segment's reach for attribution: the first takes time before it, the last time after. */
function reach(segments: readonly Segment[], index: number): Span {
  return {
    start: index === 0 ? Number.NEGATIVE_INFINITY : segments[index]!.start,
    end: index === segments.length - 1 ? Number.POSITIVE_INFINITY : segments[index]!.end,
  };
}

function stateCosts(
  segments: readonly Segment[],
  rows: readonly ItemAgentUsageRow[],
  pieces: readonly Piece[],
): { states: StatusStateCost[]; vmMs: number[] } {
  const vmSpans = union(pieces);
  const vmMs = segments.map((_, index) => {
    const { start, end } = reach(segments, index);
    return overlap(vmSpans, start, end);
  });
  const vmMicros = segments.map((_, index) => {
    const { start, end } = reach(segments, index);
    let micros = 0;
    for (const piece of pieces) {
      if (piece.rate === null || piece.host) continue;
      const ms = Math.max(0, Math.min(piece.end, end) - Math.max(piece.start, start));
      if (ms > 0) micros += estimate(ms, piece.rate);
    }
    return micros;
  });
  const states = new Map<
    string,
    StatusStateCost & { agentAmounts: Map<string, StatusAmount>; vmTotal: number }
  >();
  const forState = (segment: Segment) => {
    let entry = states.get(segment.state);
    if (!entry) {
      entry = {
        state: segment.state,
        ms: 0,
        entries: 0,
        vmMs: 0,
        turns: 0,
        agent: [],
        agentUnreported: 0,
        vm: [],
        agentAmounts: new Map(),
        vmTotal: 0,
      };
      states.set(segment.state, entry);
    }
    return entry;
  };
  segments.forEach((segment, index) => {
    const entry = forState(segment);
    entry.ms += segment.end - segment.start;
    entry.entries += 1;
    entry.vmMs += vmMs[index]!;
    entry.vmTotal += vmMicros[index]!;
  });
  for (const row of rows) {
    const entry = forState(segments[segmentAt(segments, row.observedAt)]!);
    const amount = agentAmount(row);
    if (amount === null) entry.agentUnreported += 1;
    else
      addAmount(
        entry.agentAmounts,
        amount.currency,
        amount.micros,
        amount.estimated ? amount.micros : 0,
      );
  }
  for (const row of firstTurns(rows))
    forState(segments[segmentAt(segments, row.observedAt)]!).turns += 1;
  const priced = pieces.some((piece) => piece.rate !== null && !piece.host);
  return {
    vmMs,
    states: [...states.values()].map(({ agentAmounts, vmTotal, ...entry }) => ({
      ...entry,
      agent: sorted(agentAmounts),
      vm: priced ? [{ currency: "USD", micros: vmTotal, estimatedMicros: vmTotal }] : [],
    })),
  };
}

/**
 * The issue page's time and cost model for authorized work items. The first `issue` subject is
 * the issue shown; `earlier` ones are its earlier sessions; `sibling` ones were delegated with
 * it. Records are deduplicated by their own ids, so a record reached twice counts once.
 */
export function timeCostFor(
  subjects: readonly TimeCostSubject[],
  input: TimeCostRecords,
  now: number,
  rate: VmRate,
): StatusTimeCost {
  const ids = new Set(subjects.map((subject) => subject.workItemId));
  const records: TimeCostRecords = {
    agent: [
      ...new Map(
        input.agent.filter((row) => ids.has(row.itemId)).map((row) => [row.id, row]),
      ).values(),
    ].sort((a, b) => a.observedAt - b.observedAt || a.id.localeCompare(b.id)),
    vms: [
      ...new Map(
        input.vms.filter((row) => ids.has(row.itemId)).map((row) => [row.id, row]),
      ).values(),
    ],
    ledger: [
      ...new Map(
        input.ledger
          .filter((row) => ids.has(row.itemId))
          .map((row) => [`${row.day}|${row.kind}|${row.sourceId}|${row.itemId}`, row]),
      ).values(),
    ],
    ledgerDays: input.ledgerDays,
  };
  const ledgerDays = new Set(records.ledgerDays);
  const pieces = records.vms.flatMap((vm) => piecesOf(vm, now, rate));
  const lives: Lives = new Map();
  for (const subject of subjects) {
    const { segments, end } = segmentsOf(subject, now);
    lives.set(subject.workItemId, {
      segments,
      start: subject.createdAt,
      end,
      open: segments.at(-1)?.open ?? false,
    });
  }
  const items = subjects.map((subject): StatusTimeCostItem => {
    const life = lives.get(subject.workItemId)!;
    const own = new Set([subject.workItemId]);
    const rows = records.agent.filter((row) => row.itemId === subject.workItemId);
    const mine = pieces.filter((piece) => piece.itemId === subject.workItemId);
    const { states, vmMs } = stateCosts(life.segments, rows, mine);
    const intervals = life.segments.map((segment, index): StatusStateInterval => ({
      state: segment.state,
      startedAt: iso(segment.start),
      endedAt: segment.open ? null : iso(segment.end),
      ms: segment.end - segment.start,
      entry: segment.entry,
      event: segment.event,
      kind: segment.kind,
      reason: segment.reason,
      vmMs: vmMs[index]!,
    }));
    return {
      workItemId: subject.workItemId,
      role: subject.role,
      key: subject.key,
      title: subject.title,
      state: subject.state,
      totals: totalsFor(own, lives, records, pieces, ledgerDays),
      intervals: intervals.slice(-TIME_COST_INTERVAL_LIMIT),
      intervalsOmitted: Math.max(0, intervals.length - TIME_COST_INTERVAL_LIMIT),
      states,
    };
  });
  const issueIds = new Set(
    subjects.filter((subject) => subject.role !== "sibling").map((subject) => subject.workItemId),
  );
  const hasSiblings = subjects.some((subject) => subject.role === "sibling");
  return {
    asOf: iso(now),
    ledgerThrough: records.ledgerDays.at(-1) ?? null,
    issue: totalsFor(issueIds, lives, records, pieces, ledgerDays),
    ...(hasSiblings ? { group: totalsFor(ids, lives, records, pieces, ledgerDays) } : {}),
    items,
  };
}
