import { renderMarkup } from "./theme";
import { journalCaught } from "../journal";
import { ChevronDown } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import {
  fetchCosts,
  agentMoney,
  allUnreported,
  compactTokens,
  costSums,
  money,
  type CostTotals,
} from "./costs";

function costDetails(totals: CostTotals) {
  const { agent, runner, vm } = totals;
  const unknown = allUnreported(agent);
  const amounts = Object.entries(costSums(totals)).map(([currency, value]) =>
    money(value, currency),
  );
  const items = [
    ["Agent", agentMoney(agent).join(" / ") || (unknown ? "Not reported" : money(0))],
    ["Runner", money(runner.micros)],
    ["VM", money(vm.micros)],
    ["Tokens", unknown ? "Not reported" : compactTokens(agent.totalTokens)],
  ];
  return renderToStaticMarkup(
    <details className="work-disclosure work-costs" id="work-cost-breakdown">
      <summary>
        Usage and costs<span>{unknown ? "Partial" : amounts.join(" / ")}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </summary>
      <dl>
        {items.map(([key, value]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </details>,
  );
}

export function createIssueCosts() {
  let key: string | null = null;
  let request: AbortController | undefined;
  let root: HTMLElement | null = null;
  let text = "";

  function show() {
    if (!root) return;
    if (root.innerHTML !== text) renderMarkup(root, text);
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
      const params = new URLSearchParams({ group: "item", item, billing: "paid" });
      void fetchCosts(params, signal)
        .then(({ entries, total: { agent, runner, vm } }) => {
          if (signal.aborted || entries.length === 0) return;
          text = costDetails({ agent, runner, vm });
          show();
        })
        .catch((cause) => {
          if (!signal.aborted) journalCaught(cause, "costs.issue", item);
        });
    },
  };
}
