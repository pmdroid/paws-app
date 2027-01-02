import { PLACES, WORK_ITEM_EVENT_KINDS, type Where } from "../../core";
/* Invariant: The issue page's time and cost read model, an optional part of `GET /api/issues/:id`. Figures come from Paws's own work-item history, agent usage records, issue VM records and the daily infra cost ledger, keyed by work item, never by an external issue identifier. */

export const AMOUNT_STATUSES = ["none", "reported", "estimated", "partial", "unreported"] as const;
export type AmountStatus = (typeof AMOUNT_STATUSES)[number];

export interface StatusAmount {
  currency: string;
  micros: number;
  estimatedMicros: number;
}

export interface StatusAgentSpend {
  turns: number;
  records: number;
  unreported: number;
  /* Invariant: One entry per currency, never summed across currencies. */
  amounts: StatusAmount[];
  status: AmountStatus;
}

export interface StatusVmUsage {
  runtimeMs: number;
  vms: number;
  amounts: StatusAmount[];
  unpricedMs: number;
  status: AmountStatus;
  rates?: StatusVmRate[];
}

export interface StatusVmRate {
  currency: string;
  hourlyMicros: number;
}

/* Invariant: The item's share of priced runners, from the daily ledger. Never part of `combined`. */
export interface StatusRunnerCharge {
  amounts: StatusAmount[];
  ms: number;
  status: AmountStatus;
}

export interface StatusElapsed {
  since: string;
  until: string;
  ms: number;
  /* Invariant: Some work in scope is still open, so `until` is `asOf`. */
  open: boolean;
}

export interface StatusTimeCostTotals {
  elapsed: StatusElapsed | null;
  agent: StatusAgentSpend;
  vm: StatusVmUsage;
  runner: StatusRunnerCharge;
  /* Why: Agent plus issue VM spend, per currency. Runner charges stay out. `complete` is false when either part has spend with no amount, so the sum is a lower bound. */
  combined: { amounts: StatusAmount[]; complete: boolean };
}

export interface StatusStateInterval {
  state: Where;
  startedAt: string;
  endedAt: string | null;
  ms: number;
  entry: number;
  event: string | null;
  kind: "transition" | "restart" | "ask" | null;
  reason: string | null;
  vmMs: number;
}

/* Invariant: Totals per place of the work, in the order the item first entered each. Agent amounts follow the time each usage record was observed. VM amounts are always rate estimates. */
export interface StatusStateCost {
  state: Where;
  ms: number;
  entries: number;
  vmMs: number;
  turns: number;
  agent: StatusAmount[];
  agentUnreported: number;
  vm: StatusAmount[];
}

export const TIME_COST_ROLES = ["issue", "earlier", "sibling"] as const;

export interface StatusTimeCostItem {
  workItemId: string;
  role: (typeof TIME_COST_ROLES)[number];
  /* Invariant: The issue's public key: its source identifier, or the work item id without one. */
  key: string;
  title: string;
  state: Where;
  totals: StatusTimeCostTotals;
  intervals: StatusStateInterval[];
  intervalsOmitted: number;
  states: StatusStateCost[];
}

export interface StatusTimeCost {
  asOf: string;
  ledgerThrough: string | null;
  issue: StatusTimeCostTotals;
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

function readInterval(input: unknown, path: string): StatusStateInterval {
  const body = object(input, path);
  return {
    state: oneOf(text(body, "state", path), PLACES, `${path}.state`),
    startedAt: time(body, "startedAt", path),
    endedAt: nullableTime(body, "endedAt", path),
    ms: count(body, "ms", path),
    entry: count(body, "entry", path),
    event: nullableText(body, "event", path),
    kind: body.kind === null ? null : oneOf(text(body, "kind", path), WORK_ITEM_EVENT_KINDS, path),
    reason: nullableText(body, "reason", path),
    vmMs: count(body, "vmMs", path),
  };
}

function readStateCost(input: unknown, path: string): StatusStateCost {
  const body = object(input, path);
  return {
    state: oneOf(text(body, "state", path), PLACES, `${path}.state`),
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
    state: oneOf(text(body, "state", path), PLACES, `${path}.state`),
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

/* Why: Reads the optional time and cost model. A body without it, or with one this client can't read, yields `undefined` so the rest of the issue page still renders. */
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
