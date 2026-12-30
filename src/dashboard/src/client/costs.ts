export interface CostTotals {
  agent: {
    costs: {
      currency: string;
      micros: number;
      estimatedMicros?: number;
      includedMicros?: number;
      unknownMicros?: number;
    }[];
    totalTokens: number;
    turns: number;
    unreported: number;
  };
  runner: { micros: number };
  vm: { micros: number };
}

export interface CostRow extends CostTotals {
  key: string | null;
  label?: string | null;
}

interface CostsResponse {
  total: CostTotals;
  entries: CostRow[];
}

export function money(micros: number, currency = "USD", digits = 2): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    currencyDisplay: currency === "USD" ? "symbol" : "code",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(micros / 1_000_000);
}

const count = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
export const formatCount = (value: number) => count.format(value);
export const compactTokens = (value: number) => compact.format(value);

export function allUnreported({ turns, unreported }: CostTotals["agent"]): boolean {
  return turns > 0 && turns === unreported;
}

export function costSums({ agent, runner, vm }: CostTotals): Record<string, number> {
  const machines = runner.micros + vm.micros;
  const sums: Record<string, number> = {};
  if (
    machines > 0 ||
    agent.costs.length === 0 ||
    agent.costs.some(({ currency }) => currency === "USD")
  )
    sums["USD"] = machines;
  for (const { currency, micros } of agent.costs) sums[currency] = (sums[currency] ?? 0) + micros;
  return sums;
}

/* Invariant: Round axis values for a chart whose highest bar is `max` micros, never closer than a cent. */
export function chartScale(max: number): { top: number; ticks: number[] } {
  const raw = Math.max(max / 4, 10_000);
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5].find((factor) => factor * power >= raw) ?? 10) * power;
  const steps = Math.max(1, Math.ceil(max / step));
  return { top: steps * step, ticks: Array.from({ length: steps + 1 }, (_, i) => i * step) };
}

export function agentMoney(agent: CostTotals["agent"]): string[] {
  return agent.costs.map(({ micros, currency }) => money(micros, currency));
}

export async function fetchCosts(
  params: URLSearchParams,
  signal: AbortSignal,
): Promise<CostsResponse> {
  const response = await fetch(`/api/costs?${params}`, { signal });
  if (!response.ok) throw new Error(`Costs request failed (${response.status})`);
  return (await response.json()) as CostsResponse;
}
