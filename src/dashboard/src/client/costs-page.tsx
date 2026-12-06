import { useEffect, useState } from "react";
import { dashboardIssuePath } from "../../../dashboard-links";
import { journalCaught } from "../journal";
import { CostsSettings } from "./costs-settings";
import {
  allUnreported,
  compactTokens,
  fetchCosts,
  formatCount,
  money,
  type CostRow,
  type CostTotals,
} from "./costs";
import { Button } from "./ui/button";
import { NativeSelect, NativeSelectOption } from "./ui/native-select";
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

const DAY_MS = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dateLabel = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const columns = ["Name", "Agent cost", "Runner cost", "VM cost", "Tokens", "Turns", "Not reported"];
const labels: Record<string, string> = {
  agent: "Agent",
  runner: "Runner",
  vm: "VM",
  "unused runner time": "Unused runner time",
};
const series = [
  { label: "Agent", color: "var(--accent)" },
  { label: "Runner", color: "var(--g8)" },
  { label: "VM", color: "var(--g6)" },
];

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
    <>
      {money(micros, currency)}
      {estimatedMicros > 0 && " "}
      {estimatedMicros > 0 && (
        <span
          className="text-xs text-muted-foreground"
          title={`Includes ${money(estimatedMicros, currency)} estimated from token counts and model prices`}
        >
          estimated
        </span>
      )}
      {showBillingNotes && includedMicros > 0 && (
        <span className="block text-xs text-muted-foreground">
          ≈ {money(includedMicros, currency)} covered by subscription
        </span>
      )}
      {showBillingNotes && unknownMicros > 0 && (
        <span
          className="block text-xs text-muted-foreground"
          title="Recorded before Paws knew the account type"
        >
          billing unknown
        </span>
      )}
    </>
  );
}

function currencies(rows: CostRow[]): string[] {
  return [...new Set(rows.flatMap(({ agent }) => agent.costs.map(({ currency }) => currency)))]
    .filter((currency) => currency !== "USD")
    .sort();
}

function sortedRows(rows: CostRow[]) {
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
        <a className="font-mono text-main underline" href={dashboardIssuePath(key)}>
          {key}
        </a>
        {label ? ` · ${label}` : ""}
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
  return (
    <Table aria-label="Cost breakdown" className="min-w-[39rem] border-0 tabular-nums">
      <TableHeader>
        <TableRow>
          {columns.map((column, i) => (
            <TableHead key={column} scope="col" className={i ? "text-right whitespace-nowrap" : ""}>
              {column}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {sortedRows(rows).map(({ key, label, scope, agent, runner, vm }) => {
          const unreported = allUnreported(agent);
          const cells = [
            money(runner.micros),
            money(vm.micros),
            unreported ? "Not reported" : formatCount(agent.totalTokens),
            formatCount(agent.turns),
            formatCount(agent.unreported),
          ];
          return (
            <TableRow key={JSON.stringify([key, scope])}>
              <th scope="row" className="min-w-32 px-3 py-2 text-left font-medium">
                {costRowName(group, key, label)}
                {scope === "project" && (
                  <span className="ml-2 inline-block rounded-base border border-border px-1 text-[length:var(--t-meta)] font-normal text-muted-foreground">
                    Project total
                  </span>
                )}
              </th>
              <TableCell className="py-1 text-right whitespace-nowrap">
                {agent.costs.length
                  ? agent.costs.map((cost) => (
                      <span className="block" key={cost.currency}>
                        <AgentAmount {...cost} showBillingNotes={showBillingNotes} />
                      </span>
                    ))
                  : unreported
                    ? "Not reported"
                    : money(0)}
              </TableCell>
              {cells.map((value, i) => (
                <TableCell key={columns[i + 2]} className="py-1 text-right whitespace-nowrap">
                  {value}
                </TableCell>
              ))}
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function DailyChart({ rows, from, days }: { rows: CostRow[]; from: string; days: number }) {
  const byDay = new Map(rows.map((row) => [row.key, row]));
  const dates = Array.from({ length: days }, (_, i) => Date.parse(from) + i * DAY_MS);
  return (
    <section className="grid gap-3 border-t border-border pt-4" aria-labelledby="daily-costs">
      <h2 id="daily-costs" className="text-[length:var(--t-head)] font-semibold">
        Daily costs
      </h2>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {series.map(({ label, color }) => (
          <li key={label} className="flex items-center gap-2">
            <span className="size-2" style={{ backgroundColor: color }} />
            {label}
          </li>
        ))}
      </ul>
      {["USD", ...currencies(rows)].map((currency) => {
        const stacks = dates.map((date) => {
          const row = byDay.get(day(date));
          return [
            agentMicros(row, currency),
            currency === "USD" ? (row?.runner.micros ?? 0) : 0,
            currency === "USD" ? (row?.vm.micros ?? 0) : 0,
          ];
        });
        const max = Math.max(
          ...stacks.map((stack) => stack.reduce((sum, value) => sum + value, 0)),
        );
        return (
          <div key={currency}>
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>{currency}</span>
              <span>{money(max, currency)}</span>
            </div>
            <div
              role="img"
              aria-label={`Daily stacked cost bars in ${currency}. The table lists exact values.`}
              className="flex h-24 gap-px border-y border-border sm:gap-0.5"
            >
              {stacks.map((stack, index) => (
                <div
                  key={dates[index]}
                  className="flex min-w-0 flex-1 flex-col-reverse"
                  title={`${dateLabel.format(dates[index])} · ${stack.map((value, i) => `${series[i]?.label} ${money(value, currency)}`).join(" · ")}`}
                >
                  {stack.map((value, i) => (
                    <span
                      key={series[i]?.label}
                      style={{
                        backgroundColor: series[i]?.color,
                        height: `${max ? (value / max) * 100 : 0}%`,
                      }}
                    />
                  ))}
                </div>
              ))}
            </div>
            <div className="mt-1 flex justify-between text-xs text-muted-foreground">
              <span>{dateLabel.format(dates[0])}</span>
              <span>{dateLabel.format(dates.at(-1))}</span>
            </div>
          </div>
        );
      })}
    </section>
  );
}

type LoadedCosts = Awaited<ReturnType<typeof fetchCosts>> & { from: string; unused: number | null };
type Result = { key: string; data: LoadedCosts | null };

export function CostsPage({ admin }: { admin: boolean }) {
  const [revision, setRevision] = useState(0);
  return (
    <Tabs
      defaultValue="overview"
      onValueChange={(tab) => {
        if (tab === "overview" && admin) setRevision((value) => value + 1);
      }}
    >
      <h1 className="mb-2 text-[length:var(--t-title)] font-semibold">Costs</h1>
      <p className="mb-2 text-muted-foreground">
        Subscription usage is shown at what it would cost per token. Choose Paid usage only to see
        extra usage and API keys.
      </p>
      <TabsList aria-label="Costs">
        <TabsTrigger value="overview">Overview</TabsTrigger>
        <TabsTrigger value="settings">Settings</TabsTrigger>
      </TabsList>
      <TabsContent value="overview" keepMounted>
        <CostsOverview admin={admin} revision={revision} />
      </TabsContent>
      <TabsContent value="settings">
        <CostsSettings admin={admin} />
      </TabsContent>
    </Tabs>
  );
}

function CostsOverview({ admin, revision }: { admin: boolean; revision: number }) {
  const [days, setDays] = useState(30);
  const [group, setGroup] = useState("day");
  const [paidOnly, setPaidOnly] = useState(
    () => new URLSearchParams(window.location.search).get("billing") === "paid",
  );
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  const key = JSON.stringify([group, days, paidOnly, retry, admin, revision]);
  const data = result?.key === key ? result.data : undefined;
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
        if (!signal.aborted) setResult({ key, data: { ...response, from, unused } });
      })
      .catch((cause) => {
        if (signal.aborted) return;
        journalCaught(cause, "costs.dashboard", null);
        setResult({ key, data: null });
      });
    return () => controller.abort();
  }, [admin, days, group, key, paidOnly]);
  const agent = data?.total.agent;
  const noUsage = agent !== undefined && allUnreported(agent);
  return (
    <section className="grid min-w-0 gap-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2 [&>[data-slot=native-select-wrapper]]:w-auto">
          <NativeSelect
            aria-label="Date range"
            value={days}
            onChange={(event) => setDays(Number(event.target.value))}
          >
            {[7, 30, 90].map((range) => (
              <NativeSelectOption key={range} value={range}>
                Last {range} days
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="Group by"
            value={group}
            onChange={(event) => setGroup(event.target.value)}
          >
            {(admin ? [...groups, ...adminGroups] : groups).map(([value, name]) => (
              <NativeSelectOption key={value} value={value}>
                {name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="Billing"
            value={paidOnly ? "paid" : "all"}
            onChange={(event) => {
              const paid = event.target.value === "paid";
              const url = new URL(window.location.href);
              if (paid) url.searchParams.set("billing", "paid");
              else url.searchParams.delete("billing");
              window.history.replaceState(window.history.state, "", url);
              setPaidOnly(paid);
            }}
          >
            <NativeSelectOption value="all">All usage</NativeSelectOption>
            <NativeSelectOption value="paid">Paid usage only</NativeSelectOption>
          </NativeSelect>
        </div>
      </header>
      {data === undefined && (
        <p className="text-muted-foreground" role="status">
          Loading costs…
        </p>
      )}
      {data === null && (
        <div className="flex items-center gap-3" role="alert">
          <p>Could not load costs.</p>
          <Button variant="neutral" size="sm" onClick={() => setRetry(retry + 1)}>
            Retry
          </Button>
        </div>
      )}
      {data && (
        <>
          <dl
            aria-label="Cost totals"
            className="grid grid-cols-2 gap-4 border-t border-border pt-4 text-sm tabular-nums sm:grid-cols-4 [&_dt]:text-xs [&_dt]:text-muted-foreground"
          >
            <div>
              <dt>Agent cost</dt>
              {data.total.agent.costs.length ? (
                data.total.agent.costs.map((cost) => (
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
              <dd>{money(data.total.runner.micros)}</dd>
              {admin && (
                <dd className="text-xs text-muted-foreground">
                  Unused runner time
                  {data.unused === null ? " unavailable" : ` · ${money(data.unused)}`}
                </dd>
              )}
            </div>
            <div>
              <dt>VM cost</dt>
              <dd>{money(data.total.vm.micros)}</dd>
            </div>
            <div>
              <dt>Total tokens</dt>
              <dd title={agent && !noUsage ? formatCount(agent.totalTokens) : undefined}>
                {noUsage ? "Not reported" : compactTokens(agent?.totalTokens ?? 0)}
              </dd>
            </div>
          </dl>
          {data.entries.length === 0 ? (
            <p className="border-t border-border pt-4 text-muted-foreground">
              No costs for this date range.
            </p>
          ) : (
            <>
              {group === "day" && <DailyChart rows={data.entries} from={data.from} days={days} />}
              <div className="min-w-0 border-t border-border">
                <CostTable rows={data.entries} group={group} showBillingNotes={!paidOnly} />
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
