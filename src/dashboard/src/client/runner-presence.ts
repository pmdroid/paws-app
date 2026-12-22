import { journalCaught } from "../journal";

/** Runners heartbeat this often. */
export const RUNNER_HEARTBEAT_MS = 15_000;
/** Four missed beats mark a runner offline. */
const RUNNER_OFFLINE_MS = 4 * RUNNER_HEARTBEAT_MS;

type SeenRunner = { status: string; metrics: { reportedAt: number } | null };

export type RunnerPresence = { online: number; total: number };

export function runnerOnline(runner: SeenRunner, now: number): boolean {
  const seen = runner.metrics?.reportedAt;
  return runner.status !== "revoked" && seen !== undefined && now - seen <= RUNNER_OFFLINE_MS;
}

/** How many runners are online for the line under the sidebar, or null when that isn't known. */
export function createRunnerPresence(
  changed: (presence: RunnerPresence | null) => void,
  fetchImpl: (path: string, init: RequestInit) => Promise<Response> = (path, init) =>
    fetch(path, init),
) {
  let token = 0;
  return {
    reset() {
      token++;
      changed(null);
    },
    async refresh(now: () => number = Date.now) {
      const at = ++token;
      try {
        const response = await fetchImpl("/api/runners", {
          cache: "no-store",
          headers: { Accept: "application/json" },
        });
        if (!response.ok) {
          if (at === token) changed(null);
          return;
        }
        const { runners } = (await response.json()) as { runners: SeenRunner[] };
        if (at !== token) return;
        const known = runners.filter((runner) => runner.status !== "revoked");
        const online = known.filter((runner) => runnerOnline(runner, now())).length;
        changed(known.length > 0 ? { online, total: known.length } : null);
      } catch (error) {
        journalCaught(error, "runnerPresence.refresh", null);
      }
    },
  };
}
