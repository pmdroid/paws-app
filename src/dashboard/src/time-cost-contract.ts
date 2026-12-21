/**
 * The issue page's time and cost read model, an optional part of `GET /api/issues/:id`.
 * Figures come from Paws's own work-item history, agent usage records, issue VM records and
 * the daily infra cost ledger, keyed by work item, never by an external issue identifier.
 */

/**
 * How far an amount is known. `none`: no record in scope, so there is nothing to price.
 * `reported`: every record carries a reported or ledger amount, which may be zero.
 * `estimated`: some of it is priced from Paws's model or VM rates. `partial`: some records
 * carry no amount and no rate. `unreported`: none of them do.
 */
export const AMOUNT_STATUSES = ["none", "reported", "estimated", "partial", "unreported"] as const;
export type AmountStatus = (typeof AMOUNT_STATUSES)[number];

/** Micros of one currency; `estimatedMicros` of `micros` are estimates. */
export interface StatusAmount {
  currency: string;
  micros: number;
  estimatedMicros: number;
}

/** Agent spend: every agent usage record in scope, Closeout review included. */
export interface StatusAgentSpend {
  /** Agent turns: one per runner turn of the coding agent, review and helper calls left out. */
  turns: number;
  /** Agent usage records in scope. */
  records: number;
  /** Records with neither a reported cost nor a model price to estimate one. */
  unreported: number;
  /** One entry per currency, never summed across currencies. */
  amounts: StatusAmount[];
  status: AmountStatus;
}

/** Issue VM runtime from the VMs' awake intervals, whatever state the item was in. */
export interface StatusVmUsage {
  /** Wall time any issue VM in scope was awake; VMs awake at once count once. */
  runtimeMs: number;
  /** Issue VMs in scope, replaced and deleted ones included. */
  vms: number;
  /** Ledger charges for priced days and rate estimates after them. */
  amounts: StatusAmount[];
  /** Awake time Paws has no price for. Time on a host runner is a runner charge instead. */
  unpricedMs: number;
  status: AmountStatus;
  /**
   * The hourly rates Paws priced this runtime at, one per distinct rate, in micros. Absent in
   * older payloads. Ledger days use the ledger's charge, not these rates.
   */
  rates?: StatusVmRate[];
}

/** One hourly VM rate: `hourlyMicros` of `currency` per hour of awake runtime. */
export interface StatusVmRate {
  currency: string;
  hourlyMicros: number;
}

/** The item's share of priced runners, from the daily ledger. Never part of `combined`. */
export interface StatusRunnerCharge {
  amounts: StatusAmount[];
  ms: number;
  status: AmountStatus;
}

export interface StatusElapsed {
  since: string;
  until: string;
  /** Wall time of the work in scope; work running at once counts once. */
  ms: number;
  /** Some work in scope is still open, so `until` is `asOf`. */
  open: boolean;
}

export interface StatusTimeCostTotals {
  elapsed: StatusElapsed | null;
  agent: StatusAgentSpend;
  vm: StatusVmUsage;
  runner: StatusRunnerCharge;
  /**
   * Agent plus issue VM spend, per currency. Runner charges stay out. `complete` is false when
   * either part has spend with no amount, so the sum is a lower bound.
   */
  combined: { amounts: StatusAmount[]; complete: boolean };
}

/** One stay in one engine state. A state entered again starts a new interval. */
export interface StatusStateInterval {
  state: string;
  startedAt: string;
  /** Null while the item is still in it. A terminal state is a zero-length snapshot. */
  endedAt: string | null;
  ms: number;
  /** The nth time the item entered this state, from 1. */
  entry: number;
  /** The event that entered it, null for the state the item started in. */
  event: string | null;
  kind: "transition" | "restart" | "ask" | null;
  reason: string | null;
  /** Issue VM awake time during this interval. */
  vmMs: number;
}

/**
 * Totals per engine state, in the order the item first entered each. Agent amounts follow the
 * time each usage record was observed. VM amounts are always rate estimates.
 */
export interface StatusStateCost {
  state: string;
  ms: number;
  entries: number;
  vmMs: number;
  turns: number;
  agent: StatusAmount[];
  agentUnreported: number;
  vm: StatusAmount[];
}

export const TIME_COST_ROLES = ["issue", "earlier", "sibling"] as const;

/** One work item's own figures: the issue shown, an earlier session of it, or a sibling. */
export interface StatusTimeCostItem {
  workItemId: string;
  role: (typeof TIME_COST_ROLES)[number];
  /** The issue's public key: its source identifier, or the work item id without one. */
  key: string;
  title: string;
  state: string;
  totals: StatusTimeCostTotals;
  /** The newest state intervals, oldest first; `intervalsOmitted` older ones are left out. */
  intervals: StatusStateInterval[];
  intervalsOmitted: number;
  states: StatusStateCost[];
}

export interface StatusTimeCost {
  /** When the figures were read. Open work counts up to here. */
  asOf: string;
  /** The last day the daily infra ledger priced. Later VM time is estimated from rates. */
  ledgerThrough: string | null;
  /** Every session of this issue, shared records counted once. */
  issue: StatusTimeCostTotals;
  /** This issue with the work items delegated with it, when there are any. */
  group?: StatusTimeCostTotals;
  items: StatusTimeCostItem[];
}

class TimeCostContractError extends Error {}

function object(input: unknown, path: string): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new TimeCostContractError(`${path} must be an object`);
  return input as Record<string, unknown>;
}

function list(body: Record<string, unknown>, key: string, path: string): unknown[] {
  const value = body[key];
  if (!Array.isArray(value)) throw new TimeCostContractError(`${path}.${key} must be an array`);
  return value;
}

function text(body: Record<string, unknown>, key: string, path: string): string {
  const value = body[key];
  if (typeof value !== "string") throw new TimeCostContractError(`${path}.${key} must be a string`);
  return value;
}

function nullableText(body: Record<string, unknown>, key: string, path: string): string | null {
  return body[key] === null ? null : text(body, key, path);
}

function time(body: Record<string, unknown>, key: string, path: string): string {
  const value = text(body, key, path);
  if (Number.isNaN(Date.parse(value)))
    throw new TimeCostContractError(`${path}.${key} must be a timestamp`);
  return value;
}

function nullableTime(body: Record<string, unknown>, key: string, path: string): string | null {
  return body[key] === null ? null : time(body, key, path);
}

function count(body: Record<string, unknown>, key: string, path: string): number {
  const value = body[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
    throw new TimeCostContractError(`${path}.${key} must be an integer >= 0`);
  return value;
}

function flag(body: Record<string, unknown>, key: string, path: string): boolean {
  const value = body[key];
  if (typeof value !== "boolean")
    throw new TimeCostContractError(`${path}.${key} must be a boolean`);
  return value;
}

function oneOf<T extends string>(value: string, allowed: readonly T[], path: string): T {
  if (!(allowed as readonly string[]).includes(value))
    throw new TimeCostContractError(`${path} must be one of ${allowed.join(", ")}`);
  return value as T;
}

function readAmount(input: unknown, path: string): StatusAmount {
  const body = object(input, path);
  const micros = count(body, "micros", path);
  const estimatedMicros = count(body, "estimatedMicros", path);
  if (estimatedMicros > micros)
    throw new TimeCostContractError(`${path}.estimatedMicros must not exceed micros`);
  return { currency: text(body, "currency", path), micros, estimatedMicros };
}

function readAmounts(body: Record<string, unknown>, key: string, path: string): StatusAmount[] {
  return list(body, key, path).map((entry, index) => readAmount(entry, `${path}.${key}[${index}]`));
}

function readRates(body: Record<string, unknown>, path: string): StatusVmRate[] {
  return list(body, "rates", path).map((entry, index) => {
    const rate = object(entry, `${path}.rates[${index}]`);
    return {
      currency: text(rate, "currency", `${path}.rates[${index}]`),
      hourlyMicros: count(rate, "hourlyMicros", `${path}.rates[${index}]`),
    };
  });
}

function status(body: Record<string, unknown>, path: string): AmountStatus {
  return oneOf(text(body, "status", path), AMOUNT_STATUSES, `${path}.status`);
}

function readTotals(input: unknown, path: string): StatusTimeCostTotals {
  const body = object(input, path);
  const elapsed = body.elapsed === null ? null : object(body.elapsed, `${path}.elapsed`);
  const agent = object(body.agent, `${path}.agent`);
  const vm = object(body.vm, `${path}.vm`);
  const runner = object(body.runner, `${path}.runner`);
  const combined = object(body.combined, `${path}.combined`);
  const at = (part: string) => `${path}.${part}`;
  return {
    elapsed:
      elapsed === null
        ? null
        : {
            since: time(elapsed, "since", at("elapsed")),
            until: time(elapsed, "until", at("elapsed")),
            ms: count(elapsed, "ms", at("elapsed")),
            open: flag(elapsed, "open", at("elapsed")),
          },
    agent: {
      turns: count(agent, "turns", at("agent")),
      records: count(agent, "records", at("agent")),
      unreported: count(agent, "unreported", at("agent")),
      amounts: readAmounts(agent, "amounts", at("agent")),
      status: status(agent, at("agent")),
    },
    vm: {
      runtimeMs: count(vm, "runtimeMs", at("vm")),
      vms: count(vm, "vms", at("vm")),
      amounts: readAmounts(vm, "amounts", at("vm")),
      unpricedMs: count(vm, "unpricedMs", at("vm")),
      status: status(vm, at("vm")),
      ...(vm.rates === undefined ? {} : { rates: readRates(vm, at("vm")) }),
    },
    runner: {
      amounts: readAmounts(runner, "amounts", at("runner")),
      ms: count(runner, "ms", at("runner")),
      status: status(runner, at("runner")),
    },
    combined: {
      amounts: readAmounts(combined, "amounts", at("combined")),
      complete: flag(combined, "complete", at("combined")),
    },
  };
}

const INTERVAL_KINDS = ["transition", "restart", "ask"] as const;

function readInterval(input: unknown, path: string): StatusStateInterval {
  const body = object(input, path);
  return {
    state: text(body, "state", path),
    startedAt: time(body, "startedAt", path),
    endedAt: nullableTime(body, "endedAt", path),
    ms: count(body, "ms", path),
    entry: count(body, "entry", path),
    event: nullableText(body, "event", path),
    kind: body.kind === null ? null : oneOf(text(body, "kind", path), INTERVAL_KINDS, path),
    reason: nullableText(body, "reason", path),
    vmMs: count(body, "vmMs", path),
  };
}

function readStateCost(input: unknown, path: string): StatusStateCost {
  const body = object(input, path);
  return {
    state: text(body, "state", path),
    ms: count(body, "ms", path),
    entries: count(body, "entries", path),
    vmMs: count(body, "vmMs", path),
    turns: count(body, "turns", path),
    agent: readAmounts(body, "agent", path),
    agentUnreported: count(body, "agentUnreported", path),
    vm: readAmounts(body, "vm", path),
  };
}

function readTimeCostItem(input: unknown, path: string): StatusTimeCostItem {
  const body = object(input, path);
  return {
    workItemId: text(body, "workItemId", path),
    role: oneOf(text(body, "role", path), TIME_COST_ROLES, `${path}.role`),
    key: text(body, "key", path),
    title: text(body, "title", path),
    state: text(body, "state", path),
    totals: readTotals(body.totals, `${path}.totals`),
    intervals: list(body, "intervals", path).map((entry, index) =>
      readInterval(entry, `${path}.intervals[${index}]`),
    ),
    intervalsOmitted: count(body, "intervalsOmitted", path),
    states: list(body, "states", path).map((entry, index) =>
      readStateCost(entry, `${path}.states[${index}]`),
    ),
  };
}

/**
 * Reads the optional time and cost model. A body without it, or with one this client can't
 * read, yields `undefined` so the rest of the issue page still renders.
 */
export function readTimeCost(
  input: unknown,
  path = "issue.timeCost",
  onError: (error: unknown) => void = () => {},
): StatusTimeCost | undefined {
  if (input === undefined || input === null) return undefined;
  try {
    const body = object(input, path);
    return {
      asOf: time(body, "asOf", path),
      ledgerThrough: nullableText(body, "ledgerThrough", path),
      issue: readTotals(body.issue, `${path}.issue`),
      ...(body.group === undefined ? {} : { group: readTotals(body.group, `${path}.group`) }),
      items: list(body, "items", path).map((entry, index) =>
        readTimeCostItem(entry, `${path}.items[${index}]`),
      ),
    };
  } catch (error) {
    onError(error);
    return undefined;
  }
}
