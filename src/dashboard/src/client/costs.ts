import { journalCaught } from "../journal";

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
  scope?: "project";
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

/** Agent, runner and VM cost per currency; runners and VMs are priced in US dollars. */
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

/** Round axis values for a chart whose highest bar is `max` micros, never closer than a cent. */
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

export function createIssueCosts() {
  let key: string | null = null;
  let request: AbortController | undefined;
  let root: HTMLElement | null = null;
  let text = "";

  function show() {
    if (!root) return;
    if (root.textContent !== text) root.textContent = text;
    root.hidden = text === "";
  }

  return {
    mount(element: HTMLElement | null, item: string | null, reader: string) {
      root = element;
      const next = item && element ? JSON.stringify([reader, item]) : null;
      if (next === key) {
        show();
        return;
      }
      request?.abort();
      key = next;
      text = "";
      show();
      if (next === null || item === null) return;
      request = new AbortController();
      const { signal } = request;
      const params = new URLSearchParams({ group: "item", item });
      void fetchCosts(params, signal)
        .then(({ entries, total: { agent, runner, vm } }) => {
          if (signal.aborted || entries.length === 0) return;
          const usage = allUnreported(agent);
          text = [
            `Costs: agent ${agentMoney(agent).join(" / ") || (usage ? "Not reported" : money(0))}`,
            `runner ${money(runner.micros)}`,
            `VM ${money(vm.micros)}`,
            usage ? "tokens not reported" : `${compactTokens(agent.totalTokens)} tokens`,
          ].join(" · ");
          show();
        })
        .catch((cause) => {
          if (!signal.aborted) journalCaught(cause, "costs.issue", item);
        });
    },
  };
}
