import { defaultRecorder, type MetricsRecorder } from "./recorder";

export const DB_CALL_METRIC = "db.call";
const SLOW_DB_CALL_MS = 250;
const MINUTE_MS = 60_000;

export function observeDbCalls(options: {
  recorder?: MetricsRecorder;
  log: (line: string, level: "warning") => void;
  now?: () => number;
}): (ms: number, site: string) => void {
  const recorder = options.recorder ?? defaultRecorder;
  const now = options.now ?? Date.now;
  const sites = new Map<string, { minute: number; calls: number; logged: boolean }>();
  return (ms, site) => {
    recorder.recordDuration(DB_CALL_METRIC, { site }, ms);
    const minute = Math.floor(now() / MINUTE_MS);
    let seen = sites.get(site);
    if (seen?.minute !== minute) {
      seen = { minute, calls: 0, logged: false };
      sites.set(site, seen);
    }
    seen.calls += 1;
    if (ms <= SLOW_DB_CALL_MS || seen.logged) return;
    seen.logged = true;
    options.log(
      `slow db call site=${site} ms=${Math.round(ms)} calls_last_minute=${seen.calls}`,
      "warning",
    );
  };
}
