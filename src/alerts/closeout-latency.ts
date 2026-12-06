import type { Db } from "../db";
import { readCloseoutLatency } from "../metrics";
import type { Alert } from "./alerts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function minutes(ms: number | null): string {
  return ms === null ? "unavailable" : `${(ms / MINUTE).toFixed(1)} min`;
}

function medianDetail(latency: Awaited<ReturnType<typeof readCloseoutLatency>>): string {
  const total = minutes(latency.p50Ms);
  if (latency.count === 0) return total;
  return `${total} (overhead ${minutes(latency.overheadP50Ms)}, checks ${minutes(latency.checkP50Ms)})`;
}

export async function closeoutLatencyAlerts(db: Db, now: number): Promise<Alert[]> {
  const from = now - 6 * HOUR;
  const current = await readCloseoutLatency(db, { from, to: now, now });
  const longOpen = current.open.filter(({ ageMs, executing }) => ageMs > 20 * MINUTE && !executing);
  const hasLongOpen = longOpen.length >= 3;
  const median = current.overheadP50Ms ?? 0;
  const slow = current.count >= 10 && median > 5 * MINUTE;
  if (!slow && !hasLongOpen) return [];

  const baseline = await readCloseoutLatency(db, { from: from - 7 * 24 * HOUR, to: from, now });
  const critical = slow && median > 15 * MINUTE;
  const warning =
    slow &&
    baseline.count >= 50 &&
    baseline.overheadP50Ms !== null &&
    median > 2 * baseline.overheadP50Ms;
  const detail =
    `Last 6 hours had ${current.count} accepted episodes with p50 ${medianDetail(current)} and p95 ${minutes(current.p95Ms)}. ` +
    `The preceding 7 days had ${baseline.count} accepted episodes with p50 ${medianDetail(baseline)}.`;
  const alerts: Alert[] = [];
  if (critical || warning) {
    alerts.push({
      id: "closeout_slow",
      severity: critical ? "critical" : "warning",
      title: "Closeout is slow after agent turns",
      detail,
      since: from,
      count: current.count,
    });
  }
  if (hasLongOpen) {
    alerts.push({
      id: "closeout_open_long",
      severity: "warning",
      title: `${longOpen.length} Closeout episodes have been open for over 20 minutes`,
      detail,
      since: longOpen.reduce((oldest, turn) => Math.min(oldest, turn.turnEndedAt), now),
      count: longOpen.length,
    });
  }
  return alerts;
}
