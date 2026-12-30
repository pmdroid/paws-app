import { localWorkspace } from "./workspace-identity";
import { useEffect, useState } from "react";
import { dashboardIssuePath } from "../../../dashboard-links";
import { journalCaught } from "../journal";
import { CostsSettings } from "./costs-settings";
import {
  allUnreported,
  chartScale,
  compactTokens,
  costSums,
  fetchCosts,
  formatCount,
  money,
  type CostRow,
  type CostTotals,
} from "./costs";
import { Button } from "./ui/button";
import { ArrowDown, ArrowUp, ArrowLeft, Download, Settings, X } from "lucide-react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";

const groups = [
  ["day", "Day"],
  ["project", "Project"],
  ["repository", "Repository"],
  ["agent", "Agent"],
  ["model", "Model"],
  ["item", "Issue"],
  ["kind", "Kind"],
] as const;
const adminGroups = [
  ["member", "Member"],
  ["account", "Account"],
  ["runner", "Runner"],
] as const;

const ranges = [7, 30, 90];

const DAY_MS = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dateLabel = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });
const labels: Record<string, string> = {
  agent: "Agent",
  runner: "Runner",
  vm: "VM",
  "unused runner time": "Unused runner time",
};

function agentMicros(row: CostTotals | undefined, currency: string): number {
  return row?.agent.costs.find((cost) => cost.currency === currency)?.micros ?? 0;
}

function AgentAmount({
  micros,
  currency,
  estimatedMicros = 0,
  includedMicros = 0,
  unknownMicros = 0,
  showBillingNotes,
}: CostTotals["agent"]["costs"][number] & { showBillingNotes: boolean }) {
  return (
    <span className="costs-amount">
      <span>{money(micros, currency)}</span>
      {estimatedMicros > 0 && " "}
      {estimatedMicros > 0 && (
        <span
          className="costs-note costs-estimated"
          title={`Includes ${money(estimatedMicros, currency)} estimated from token counts and models.dev prices`}
        >
          estimated
        </span>
      )}
      {showBillingNotes && includedMicros > 0 && (
        <span className="costs-note" title="Covered by subscription">
          ≈ {money(includedMicros, currency)} covered
          <span className="costs-note-end"> by subscription</span>
        </span>
      )}
      {showBillingNotes && unknownMicros > 0 && (
        <span className="costs-note" title="Recorded before Paws knew the account type">
          billing unknown
        </span>
      )}
    </span>
  );
}

function currencies(rows: CostRow[]): string[] {
  return [...new Set(rows.flatMap(({ agent }) => agent.costs.map(({ currency }) => currency)))]
    .filter((currency) => currency !== "USD")
    .sort();
}

function sortedRows(rows: CostRow[], descending: boolean) {
  const others = currencies(rows);
  const usd = (row: CostRow) => agentMicros(row, "USD") + row.runner.micros + row.vm.micros;
  return rows.toSorted((a, b) => {
    const systemLast = Number(a.key === "system") - Number(b.key === "system");
    if (systemLast) return systemLast;
    const difference = usd(b) - usd(a);
    if (difference) return descending ? difference : -difference;
    for (const currency of others) {
      const byCurrency = agentMicros(b, currency) - agentMicros(a, currency);
      if (byCurrency) return descending ? byCurrency : -byCurrency;
    }
    return (a.key ?? "").localeCompare(b.key ?? "");
  });
}

function costRowName(group: string, key: CostRow["key"], label: CostRow["label"]) {
  if (key === null) return "Unassigned";
  if (key === "system") return "System";
  if (group === "item") {
    return (
      <>
        <a className="costs-issue" href={dashboardIssuePath(key)}>
          {key}
        </a>
        {label && <span className="sr-only"> · </span>}
        {label}
      </>
    );
  }
  if (group === "day") {
    const date = Date.parse(key);
    return (
      <>
        {dateLabel.format(date)} <span className="costs-note">{weekday.format(date)}</span>
      </>
    );
  }
  return label ?? (group === "kind" ? labels[key] : undefined) ?? key;
}

function CostTable({
  descending,
  sort,
  rows,
  group,
  showBillingNotes,
}: {
  descending: boolean;
  sort: () => void;
  rows: CostRow[];
  group: string;
  showBillingNotes: boolean;
}) {
  const name = [...groups, ...adminGroups].find(([value]) => value === group)?.[1] ?? "Name";
  const columns = [name, "Agent", "Runner", "VM", "Tokens", "Turns", "Total"];
  const sums = rows.map((row) => costSums(row));
  const barCurrency = sums.some(({ USD = 0 }) => USD > 0) ? "USD" : currencies(rows)[0];
  const max = Math.max(...sums.map((sum) => sum[barCurrency ?? "USD"] ?? 0));
  return (
    <Table aria-label="Cost breakdown" className="op-table">
      <TableHeader>
        <TableRow>
          {columns.map((column, i) => (
            <TableHead
              key={i + column}
              aria-sort={column === "Total" ? (descending ? "descending" : "ascending") : undefined}
              scope="col"
            >
              {column === "Total" ? (
                <button className="line" onClick={sort}>
                  Total {descending ? <ArrowDown /> : <ArrowUp />}
                </button>
              ) : (
                column
              )}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => {
          const { key, label, agent, runner, vm } = row;
          const unreported = allUnreported(agent);
          const sum = costSums(row);
          const share = max ? ((sum[barCurrency ?? "USD"] ?? 0) / max) * 100 : 0;
          const cells = [
            money(runner.micros),
            money(vm.micros),
            unreported ? "Not reported" : compactTokens(agent.totalTokens),
            formatCount(agent.turns),
          ];
          return (
            <TableRow key={JSON.stringify(key)}>
              <th scope="row">
                <div className="costs-name" title={label ?? undefined}>
                  {costRowName(group, key, label)}
                </div>
              </th>
              <TableCell data-label="Agent">
                {agent.costs.length
                  ? agent.costs.map((cost) => (
                      <AgentAmount
                        key={cost.currency}
                        {...cost}
                        showBillingNotes={showBillingNotes}
                      />
                    ))
                  : unreported
                    ? "Not reported"
                    : money(0)}
              </TableCell>
              {cells.map((value, i) => (
                <TableCell data-label={columns[i + 2]} key={columns[i + 2]}>
                  {value}
                  {i === 3 && agent.unreported > 0 && (
                    <small className="block">{formatCount(agent.unreported)} unreported</small>
                  )}
                </TableCell>
              ))}
              <TableCell>
                <div className="line">
                  <span className="op-meter" aria-hidden="true">
                    <i style={{ width: `${share}%` }} />
                  </span>
                  <b>
                    {unreported && !Object.values(sum).some(Boolean)
                      ? "—"
                      : Object.entries(sum).map(([currency, micros]) => (
                          <span key={currency}>{money(micros, currency)}</span>
                        ))}
                  </b>
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function DailyChart({
  rows,
  dates,
  currency,
  selected,
  pin,
}: {
  rows: CostRow[];
  dates: number[];
  currency: string;
  selected: string;
  pin: (date: string) => void;
}) {
  const [shown, setShown] = useState("");
  const byDay = new Map(rows.map((row) => [row.key, row]));
  const bars = dates.map((date) => {
    const key = day(date);
    const row = byDay.get(key);
    const agent = agentMicros(row, currency);
    const runner = currency === "USD" ? (row?.runner.micros ?? 0) : 0;
    const vm = currency === "USD" ? (row?.vm.micros ?? 0) : 0;
    return { key, date, agent, runner, vm, total: agent + runner + vm };
  });
  const { top, ticks } = chartScale(Math.max(...bars.map((v) => v.total)));
  const current = bars.find((b) => b.key === (shown || selected));
  const categories = (["agent", "runner", "vm"] as const).filter(
    (v) => currency === "USD" || v === "agent",
  );
  const xLabels = Array.from({ length: 7 }, (_, i) => Math.round(((dates.length - 1) * i) / 6));
  return (
    <section className="op-chart" aria-label={"Daily costs in " + currency}>
      <div className="line op-between">
        <h2>Daily costs{currency === "USD" ? "" : " · " + currency}</h2>
        <div className="op-key line">
          {current && (
            <b>
              {dateLabel.format(current.date)} · {money(current.total, currency)}
            </b>
          )}
          {categories.map((c) => (
            <span className={"line op-" + c} key={c}>
              <i />
              {labels[c]} {current && money(current[c], currency)}
            </span>
          ))}
        </div>
      </div>
      <div className="op-plot">
        {ticks.map((tick) => (
          <div key={tick} className="op-gridline" style={{ bottom: (tick / top) * 100 + "%" }}>
            <small>{money(tick, currency, tick % 1_000_000 ? 2 : 0)}</small>
          </div>
        ))}
        <div className="op-bars" onPointerLeave={() => setShown("")}>
          {bars.map((bar, index) => (
            <button
              key={bar.key}
              aria-label={dateLabel.format(bar.date) + " · " + money(bar.total, currency)}
              aria-pressed={selected === bar.key}
              onPointerEnter={() => setShown(bar.key)}
              onFocus={() => setShown(bar.key)}
              onBlur={() => setShown("")}
              onClick={() => pin(selected === bar.key ? "" : bar.key)}
              data-dim={!!selected && selected !== bar.key}
            >
              <span className="op-stack" style={{ height: (bar.total / top) * 100 + "%" }}>
                {categories.map((c) => (
                  <i
                    key={c}
                    className={"op-" + c}
                    style={{ height: (bar[c] / (bar.total || 1)) * 100 + "%" }}
                  />
                ))}
              </span>
              {xLabels.includes(index) && (
                <small className="op-date" data-wide={xLabels.indexOf(index) % 3 !== 0}>
                  {dateLabel.format(bar.date)}
                </small>
              )}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

function exportCosts(rows: CostRow[], group: string) {
  const csv = [
    [
      "Group",
      "Key",
      "Label",
      "Currency",
      "Agent",
      "Runner",
      "VM",
      "Total",
      "Tokens",
      "Turns",
      "Unreported",
    ],
    ...rows.flatMap((row) =>
      Object.entries(costSums(row)).map(([currency, total]) => [
        group,
        row.key ?? "",
        row.label ?? "",
        currency,
        agentMicros(row, currency) / 1e6,
        currency === "USD" ? row.runner.micros / 1e6 : "",
        currency === "USD" ? row.vm.micros / 1e6 : "",
        total / 1e6,
        allUnreported(row.agent) ? "" : row.agent.totalTokens,
        row.agent.turns,
        row.agent.unreported,
      ]),
    ),
  ];
  // Security: Spreadsheet applications interpret formula prefixes even in quoted CSV cells.
  const cell = (v: string | number) =>
    '"' + (/^[\s]*[+=@-]/.test(String(v)) ? "'" : "") + String(v).replaceAll('"', '""') + '"';
  const file = document.createElement("a");
  const url = URL.createObjectURL(
    new Blob([csv.map((row) => row.map(cell).join(",")).join("\r\n")], { type: "text/csv" }),
  );
  file.href = url;
  file.download = "paws-costs-" + group + ".csv";
  file.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Summary({
  total,
  days,
  paidOnly,
  unused,
  admin,
}: {
  total: CostTotals;
  days: number;
  paidOnly: boolean;
  unused: number | null;
  admin: boolean;
}) {
  const all = Object.entries(costSums(total));
  const noUsage = allUnreported(total.agent);
  return (
    <dl className="op-summary" aria-label="Cost totals">
      <div>
        <dt>{admin ? "Total cost" : "Your spend"}</dt>
        <dd>
          {all.map(([currency, n]) => (
            <strong key={currency}>{money(n, currency)}</strong>
          ))}
          <small>{all.map(([currency, n]) => money(n / days, currency)).join(" / ")} per day</small>
        </dd>
      </div>
      <div>
        <dt>Agent cost</dt>
        <dd data-agent-total="">
          {total.agent.costs.length ? (
            total.agent.costs.map((cost) => (
              <AgentAmount key={cost.currency} {...cost} showBillingNotes={!paidOnly} />
            ))
          ) : (
            <strong>{noUsage ? "Not reported" : money(0)}</strong>
          )}
          {paidOnly && <small>Excludes subscriptions</small>}
        </dd>
      </div>
      <div>
        <dt>Runner cost</dt>
        <dd>
          <strong>{money(total.runner.micros)}</strong>
          <small>
            {admin && unused !== null ? money(unused) + " unused runner time" : "Machine time"}
          </small>
        </dd>
      </div>
      <div>
        <dt>VM cost</dt>
        <dd>
          <strong>{money(total.vm.micros)}</strong>
          <small>Estimated usage</small>
        </dd>
      </div>
      <div>
        <dt>Total tokens</dt>
        <dd title={noUsage ? undefined : formatCount(total.agent.totalTokens)}>
          <strong>{noUsage ? "Not reported" : compactTokens(total.agent.totalTokens)}</strong>
          <small>{formatCount(total.agent.turns)} agent turns</small>
        </dd>
      </div>
    </dl>
  );
}

type LoadedCosts = Awaited<ReturnType<typeof fetchCosts>> & {
  daily: CostRow[];
  unused: number | null;
  group: string;
  days: number;
  paidOnly: boolean;
};
type Result = { key: string; data: LoadedCosts | null };

export function CostsPage({ admin }: { admin: boolean }) {
  const [tab, setTab] = useState("overview");
  const [days, setDays] = useState(30);
  const [group, setGroup] = useState(!admin ? "item" : localWorkspace() ? "repository" : "member");
  const [selected, pin] = useState("");
  const [paidOnly, setPaidOnly] = useState(
    () => !admin || new URLSearchParams(window.location.search).get("billing") !== "all",
  );
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  const now = Date.now();
  const from = day(now - (days - 1) * DAY_MS);
  const to = day(now);
  const key = JSON.stringify([group, from, to, selected, paidOnly, admin, revision]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    const filters = { from, to, ...(paidOnly ? { billing: "paid" } : {}) };
    const params = new URLSearchParams({
      group,
      ...filters,
      ...(selected ? { from: selected, to: selected } : {}),
    });
    const unusedCost = admin
      ? fetchCosts(
          new URLSearchParams({
            ...filters,
            group: "kind",
            kind: "unused runner time",
          }),
          signal,
        )
          .then(({ total }) => total.runner.micros)
          .catch((cause) => {
            if (!signal.aborted) journalCaught(cause, "costs.unused", null);
            return null;
          })
      : Promise.resolve(null);
    const daily = fetchCosts(new URLSearchParams({ group: "day", ...filters }), signal);
    void Promise.all([
      group === "day" && !selected ? daily : fetchCosts(params, signal),
      unusedCost,
      daily,
    ])
      .then(([response, unused, range]) => {
        if (!signal.aborted)
          setResult({
            key,
            data: {
              ...response,
              total: range.total,
              daily: range.entries,
              unused,
              group,
              days,
              paidOnly,
            },
          });
      })
      .catch((cause) => {
        if (signal.aborted) return;
        journalCaught(cause, "costs.dashboard", null);
        setResult({ key, data: null });
      });
    return () => controller.abort();
  }, [admin, days, group, key, paidOnly, selected, from, to]);
  const loading = result?.key !== key;
  const data = loading ? undefined : result?.data;
  const reload = () => setRevision((value) => value + 1);
  const togglePaid = () => {
    const url = new URL(window.location.href);
    if (paidOnly) url.searchParams.set("billing", "all");
    else url.searchParams.set("billing", "paid");
    window.history.replaceState(window.history.state, "", url);
    setPaidOnly(!paidOnly);
  };
  const [descending, sort] = useState(true);
  const dates = Array.from({ length: days }, (_, i) => Date.parse(from) + i * DAY_MS);
  const rows = data ? sortedRows(data.entries, descending) : [];
  return (
    <div className="op-costs op-page">
      <div className="extra-heading">
        <div>
          <div className="line">
            <h1 className="sr-only">
              {!admin ? "My costs" : localWorkspace() ? "Costs" : "Workspace costs"}
            </h1>
            {admin && (
              <Button
                size="icon"
                variant="ghost"
                aria-label={tab === "overview" ? "Cost settings" : "Cost overview"}
                title={tab === "overview" ? "Cost settings" : "Cost overview"}
                onClick={() => {
                  setTab(tab === "overview" ? "settings" : "overview");
                  if (tab === "settings" && admin) reload();
                }}
              >
                {tab === "overview" ? <Settings /> : <ArrowLeft />}
              </Button>
            )}
          </div>
          <p>
            {tab === "overview"
              ? dateLabel.format(Date.parse(from)) +
                " – " +
                dateLabel.format(Date.parse(to)) +
                " · " +
                (data ? Object.keys(costSums(data.total)).join(", ") : "USD") +
                " · UTC"
              : "Settings"}
          </p>
        </div>
        {tab === "overview" && (
          <div className="extra-buttons">
            <div className="op-range" role="group" aria-label="Date range">
              {ranges.map((range) => (
                <button
                  key={range}
                  aria-pressed={days === range}
                  onClick={() => {
                    setDays(range);
                    pin("");
                  }}
                >
                  {range} days
                </button>
              ))}
            </div>
            {admin && (
              <label className="line op-paid">
                <input type="checkbox" checked={paidOnly} onChange={togglePaid} />
                Paid usage only
              </label>
            )}
          </div>
        )}
      </div>
      {tab === "settings" ? (
        <div className="costs-settings">
          <CostsSettings admin={admin} />
        </div>
      ) : (
        <>
          {loading && (
            <p className={data ? "sr-only" : "costs-message"} role="status">
              Loading costs…
            </p>
          )}
          {!loading && data === null && (
            <div className="costs-message" role="alert">
              <p>Could not load costs.</p>
              <Button variant="neutral" size="sm" onClick={reload}>
                Retry
              </Button>
            </div>
          )}
          {data && (
            <div aria-busy={loading} data-stale={loading || undefined}>
              <Summary {...data} admin={admin} />
              {data.daily.length > 0 &&
                Object.keys(costSums(data.total)).map((currency) => (
                  <DailyChart
                    key={currency}
                    rows={data.daily}
                    dates={dates}
                    currency={currency}
                    selected={selected}
                    pin={pin}
                  />
                ))}
              <div className="line op-between op-tools">
                <h2>Breakdown</h2>
                {selected && (
                  <button
                    className="line op-clear"
                    onClick={() => pin("")}
                    aria-label="Clear selected day"
                  >
                    {dateLabel.format(Date.parse(selected))} <X />
                  </button>
                )}
                <div className="line">
                  <label>
                    Group by{" "}
                    <select
                      aria-label="Group by"
                      value={group}
                      onChange={(e) => {
                        setGroup(e.target.value);
                        sort(true);
                      }}
                    >
                      {(admin ? [...groups, ...adminGroups] : groups).map(([value, name]) => (
                        <option key={value} value={value}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={loading || !rows.length}
                    onClick={() => exportCosts(rows, data.group)}
                  >
                    <Download />
                    Export CSV
                  </Button>
                </div>
              </div>
              {rows.length ? (
                <CostTable
                  rows={rows}
                  group={data.group}
                  showBillingNotes={!data.paidOnly}
                  descending={descending}
                  sort={() => sort(!descending)}
                />
              ) : (
                <p className="costs-message">No costs for this date range.</p>
              )}
              <p className="op-note">
                {data.paidOnly
                  ? "Plan-covered tokens are excluded."
                  : "Subscription usage is valued at the equivalent API price."}{" "}
                {admin
                  ? "Totals include unused runner time."
                  : "Only charges for your work are included."}
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}
