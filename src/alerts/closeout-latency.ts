import { closeoutTestTimingsSteps, type Db } from "../db";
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
  const baselineFrom = from - 7 * 24 * HOUR;
  const current = await readCloseoutLatency(db, { from, to: now, now });
  const testTimings = await db.run((q) =>
    closeoutTestTimingsSteps(q, { from: baselineFrom, split: from, to: now }),
  );
  const currentTests = testTimings.find((timing) => timing.current);
  const baselineTests = testTimings.find((timing) => !timing.current);
  const testsSlow =
    currentTests &&
    currentTests.count >= 10 &&
    baselineTests &&
    baselineTests.count >= 30 &&
    currentTests.medianSecondsPerFile > 2 * baselineTests.medianSecondsPerFile;
  const longOpen = current.open.filter(({ ageMs, executing }) => ageMs > 20 * MINUTE && !executing);
  const hasLongOpen = longOpen.length >= 3;
  const median = current.overheadP50Ms ?? 0;
  const slow = current.count >= 10 && median > 5 * MINUTE;
  const alerts: Alert[] = [];
  if (testsSlow) {
    alerts.push({
      id: "closeout_tests_slow",
      severity: "warning",
      title: "Closeout tests are slow per file",
      detail:
        `Test runs took a median of ${currentTests.medianSecondsPerFile.toFixed(1)} s per file over ${currentTests.count} runs (${currentTests.medianFiles} files on median); ` +
        `the preceding 7 days: ${baselineTests.medianSecondsPerFile.toFixed(1)} s per file.`,
      since: from,
      count: currentTests.count,
    });
  }
  if (!slow && !hasLongOpen) return alerts;

  const baseline = await readCloseoutLatency(db, { from: baselineFrom, to: from, now });
  const critical = slow && median > 15 * MINUTE;
  const warning =
    slow &&
    baseline.count >= 50 &&
    baseline.overheadP50Ms !== null &&
    median > 2 * baseline.overheadP50Ms;
  const detail =
    `Last 6 hours had ${current.count} accepted episodes with p50 ${medianDetail(current)} and p95 ${minutes(current.p95Ms)}. ` +
    `The preceding 7 days had ${baseline.count} accepted episodes with p50 ${medianDetail(baseline)}.`;
  if (critical || warning) {
    alerts.unshift({
      id: "closeout_slow",
      severity: critical ? "critical" : "warning",
      title: "Closeout is slow after agent turns",
      detail: currentTests
        ? `${detail} The median test run in the last 6 hours covered ${currentTests.medianFiles} files.`
        : detail,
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
