import { useEffect, useState, type ComponentProps, type CSSProperties } from "react";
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
import { FilterChip, Toolbar } from "./ui/design";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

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
          title={`Includes ${money(estimatedMicros, currency)} estimated from token counts and model prices`}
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

function sortedRows(rows: CostRow[], group: string) {
  if (group === "day") return rows.toSorted((a, b) => (b.key ?? "").localeCompare(a.key ?? ""));
  const others = currencies(rows);
  const usd = (row: CostRow) => agentMicros(row, "USD") + row.runner.micros + row.vm.micros;
  return rows.toSorted((a, b) => {
    const systemLast = Number(a.key === "system") - Number(b.key === "system");
    if (systemLast) return systemLast;
    const difference = usd(b) - usd(a);
    if (difference) return difference;
    for (const currency of others) {
      const byCurrency = agentMicros(b, currency) - agentMicros(a, currency);
      if (byCurrency) return byCurrency;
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
  rows,
  group,
  showBillingNotes,
}: {
  rows: CostRow[];
  group: string;
  showBillingNotes: boolean;
}) {
  const name = [...groups, ...adminGroups].find(([value]) => value === group)?.[1] ?? "Name";
  const columns = [
    name,
    "Agent cost",
    "Runner cost",
    "VM cost",
    "Tokens",
    "Turns",
    "Not reported",
    "Total",
  ];
  const sums = rows.map((row) => costSums(row));
  const barCurrency = sums.some(({ USD = 0 }) => USD > 0) ? "USD" : currencies(rows)[0];
  const max = Math.max(...sums.map((sum) => sum[barCurrency ?? "USD"] ?? 0));
  return (
    <Table aria-label="Cost breakdown" className="costs-table">
      <TableHeader>
        <TableRow>
          {columns.map((column) => (
            <TableHead key={column} scope="col">
              {column}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {sortedRows(rows, group).map((row) => {
          const { key, label, scope, agent, runner, vm } = row;
          const unreported = allUnreported(agent);
          const sum = costSums(row);
          const share = max ? ((sum[barCurrency ?? "USD"] ?? 0) / max) * 100 : 0;
          const cells = [
            money(runner.micros),
            money(vm.micros),
            unreported ? "Not reported" : formatCount(agent.totalTokens),
            formatCount(agent.turns),
            formatCount(agent.unreported),
          ];
          return (
            <TableRow key={JSON.stringify([key, scope])}>
              <th scope="row">
                <div className="costs-name" title={label ?? undefined}>
                  {costRowName(group, key, label)}
                  {scope === "project" && (
                    <>
                      {" "}
                      <span className="costs-note">Project total</span>
                    </>
                  )}
                </div>
              </th>
              <TableCell>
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
                <TableCell key={columns[i + 2]}>{value}</TableCell>
              ))}
              <TableCell>
                <div className="costs-total">
                  <span className="costs-bar" aria-hidden="true">
                    <span style={{ width: `${share}%` }} />
                  </span>
                  <span>
                    {unreported && !Object.values(sum).some(Boolean)
                      ? "—"
                      : Object.entries(sum).map(([currency, micros]) => (
                          <span key={currency}>{money(micros, currency)}</span>
                        ))}
                  </span>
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
  named,
}: {
  rows: CostRow[];
  dates: number[];
  currency: string;
  named: boolean;
}) {
  const [shown, setShown] = useState<number | null>(null);
  const byDay = new Map(rows.map((row) => [row.key, row]));
  const bars = dates.map((date) => {
    const row = byDay.get(day(date));
    return { date, row, micros: (row && costSums(row)[currency]) ?? 0 };
  });
  const highest = bars.reduce((best, bar) => (bar.micros > best.micros ? bar : best), bars[0]!);
  const { top, ticks } = chartScale(highest.micros);
  const labelEvery = Math.ceil(dates.length / 6);
  const bar = shown === null ? undefined : bars[shown];
  return (
    <section className="costs-chart" aria-label={`Daily costs in ${currency}`}>
      <div className="costs-chart-head">
        <h2>Daily costs</h2>
        {named && <span>{currency}</span>}
        {highest.micros > 0 && (
          <span>
            Highest {money(highest.micros, currency)} on {dateLabel.format(highest.date)}
          </span>
        )}
      </div>
      <div className="costs-plot" onPointerLeave={() => setShown(null)}>
        {ticks.map((tick) => (
          <div key={tick} className="costs-tick" style={{ bottom: `${(tick / top) * 100}%` }}>
            <span>{money(tick, currency, tick % 1_000_000 ? 2 : 0)}</span>
          </div>
        ))}
        <div
          role="img"
          aria-label={`Daily cost bars in ${currency}. The table lists exact values.`}
          className="costs-bars"
        >
          {bars.map(({ date, micros }, index) => (
            <div
              key={date}
              data-shown={index === shown || undefined}
              onPointerEnter={() => setShown(index)}
            >
              <span style={{ height: `${(micros / top) * 100}%` }} />
            </div>
          ))}
        </div>
        {bar && (
          <div
            className="costs-tip"
            aria-hidden="true"
            data-side={shown! < bars.length / 2 ? "right" : "left"}
            style={{ "--at": (shown! + 0.5) / bars.length } as CSSProperties}
          >
            <p>
              {weekday.format(bar.date)}, {dateLabel.format(bar.date)}
            </p>
            <strong>{money(bar.micros, currency)}</strong>
            {currency === "USD" && (
              <dl>
                <dt>Agent</dt>
                <dd>{money(agentMicros(bar.row, currency))}</dd>
                <dt>Runner</dt>
                <dd>{money(bar.row?.runner.micros ?? 0)}</dd>
                <dt>VM</dt>
                <dd>{money(bar.row?.vm.micros ?? 0)}</dd>
              </dl>
            )}
          </div>
        )}
      </div>
      <div className="costs-days" aria-hidden="true">
        {dates.map((date, index) => (
          <span key={date}>
            {(dates.length - 1 - index) % labelEvery === 0 && <span>{dateLabel.format(date)}</span>}
          </span>
        ))}
      </div>
    </section>
  );
}

type LoadedCosts = Awaited<ReturnType<typeof fetchCosts>> & {
  from: string;
  unused: number | null;
  group: string;
  days: number;
  paidOnly: boolean;
};
type Result = { key: string; data: LoadedCosts | null };

function Choice({ active, ...props }: ComponentProps<"button"> & { active: boolean }) {
  return <button className="ds-tab" type="button" aria-pressed={active} {...props} />;
}

export function CostsPage({ admin }: { admin: boolean }) {
  const [tab, setTab] = useState("overview");
  const [days, setDays] = useState(30);
  const [group, setGroup] = useState("day");
  const [paidOnly, setPaidOnly] = useState(
    () => new URLSearchParams(window.location.search).get("billing") === "paid",
  );
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  const key = JSON.stringify([group, days, paidOnly, admin, revision]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const now = Date.now();
    const from = day(now - (days - 1) * DAY_MS);
    const to = day(now);
    const filters = { from, to, ...(paidOnly ? { billing: "paid" } : {}) };
    const params = new URLSearchParams({ group, ...filters });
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
    void Promise.all([fetchCosts(params, signal), unusedCost])
      .then(([response, unused]) => {
        if (!signal.aborted)
          setResult({ key, data: { ...response, from, unused, group, days, paidOnly } });
      })
      .catch((cause) => {
        if (signal.aborted) return;
        journalCaught(cause, "costs.dashboard", null);
        setResult({ key, data: null });
      });
    return () => controller.abort();
  }, [admin, days, group, key, paidOnly]);
  const loading = result?.key !== key;
  const data = result?.data;
  const reload = () => setRevision((value) => value + 1);
  const togglePaid = () => {
    const url = new URL(window.location.href);
    if (paidOnly) url.searchParams.delete("billing");
    else url.searchParams.set("billing", "paid");
    window.history.replaceState(window.history.state, "", url);
    setPaidOnly(!paidOnly);
  };
  return (
    <Tabs
      className="costs-page"
      value={tab}
      onValueChange={(next) => {
        setTab(next);
        if (next === "overview" && admin) reload();
      }}
    >
      <Toolbar
        title="Costs"
        summary={
          <>
            {data && (
              <p className="costs-sum" data-stale={loading || undefined}>
                {Object.entries(costSums(data.total)).map(([currency, micros]) => (
                  <b key={currency}>{money(micros, currency)}</b>
                ))}
                total
              </p>
            )}
            <TabsList aria-label="Costs" className="ds-tabs">
              <TabsTrigger value="overview" className="ds-tab">
                Overview
              </TabsTrigger>
              <TabsTrigger value="settings" className="ds-tab">
                Settings
              </TabsTrigger>
            </TabsList>
          </>
        }
        filters={
          tab === "overview" && (
            <>
              <div role="group" aria-label="Date range" className="ds-tabs">
                {ranges.map((range) => (
                  <Choice key={range} active={days === range} onClick={() => setDays(range)}>
                    {range} days
                  </Choice>
                ))}
              </div>
              <FilterChip aria-pressed={paidOnly} onClick={togglePaid}>
                Paid usage only
              </FilterChip>
            </>
          )
        }
      />
      <TabsContent value="overview" keepMounted className="costs-overview">
        <div role="group" aria-label="Group by" className="ds-tabs costs-groups">
          {(admin ? [...groups, ...adminGroups] : groups).map(([value, name]) => (
            <Choice key={value} active={group === value} onClick={() => setGroup(value)}>
              {name}
            </Choice>
          ))}
        </div>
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
            <CostsOverview data={data} admin={admin} />
          </div>
        )}
      </TabsContent>
      <TabsContent value="settings" className="costs-settings">
        <CostsSettings admin={admin} />
      </TabsContent>
    </Tabs>
  );
}

function CostsOverview({ data, admin }: { data: LoadedCosts; admin: boolean }) {
  const { total, entries, unused, group, paidOnly } = data;
  const noUsage = allUnreported(total.agent);
  const dates = Array.from({ length: data.days }, (_, i) => Date.parse(data.from) + i * DAY_MS);
  const others = currencies(entries);
  return (
    <>
      <div className="costs-summary">
        <dl aria-label="Cost totals">
          <div>
            <dt>Agent cost</dt>
            {total.agent.costs.length ? (
              total.agent.costs.map((cost) => (
                <dd key={cost.currency}>
                  <AgentAmount {...cost} showBillingNotes={!paidOnly} />
                </dd>
              ))
            ) : (
              <dd>{noUsage ? "Not reported" : money(0)}</dd>
            )}
          </div>
          <div>
            <dt>Runner cost</dt>
            <dd>{money(total.runner.micros)}</dd>
            {admin && (
              <dd className="costs-note">
                {unused === null
                  ? "Unused runner time unavailable"
                  : `${money(unused)} unused runner time`}
              </dd>
            )}
          </div>
          <div>
            <dt>VM cost</dt>
            <dd>{money(total.vm.micros)}</dd>
          </div>
          <div>
            <dt>Total tokens</dt>
            <dd title={noUsage ? undefined : formatCount(total.agent.totalTokens)}>
              {noUsage ? "Not reported" : compactTokens(total.agent.totalTokens)}
            </dd>
          </div>
        </dl>
        <p className="costs-note">
          Subscription usage is shown at what it would cost per token. Choose Paid usage only to see
          extra usage and API keys.
        </p>
      </div>
      {entries.length === 0 ? (
        <p className="costs-message">No costs for this date range.</p>
      ) : (
        <>
          {group === "day" &&
            ["USD", ...others].map((currency) => (
              <DailyChart
                key={currency}
                rows={entries}
                dates={dates}
                currency={currency}
                named={others.length > 0}
              />
            ))}
          <CostTable rows={entries} group={group} showBillingNotes={!paidOnly} />
        </>
      )}
    </>
  );
}
