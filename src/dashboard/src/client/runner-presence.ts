import type { Runner } from "./runners";
import type { RunnerPresence } from "./overview-rail";
export type { RunnerPresence } from "./overview-rail";
import { journalCaught } from "../journal";

export const RUNNER_HEARTBEAT_MS = 15_000;
const RUNNER_OFFLINE_MS = 4 * RUNNER_HEARTBEAT_MS;

type SeenRunner = { status: string; metrics: { reportedAt: number } | null };

function runnerState(
  runner: Runner,
  time: number,
): NonNullable<RunnerPresence["rows"]>[number]["state"] {
  if (!runnerOnline(runner, time)) return "Offline";
  if (runner.unhealthy || runner.helpersUndelivered) return "Unhealthy";
  if (runner.status === "paused") return "Paused";
  if (runner.status === "draining") return "Draining";
  return runner.idle ? "Available" : "Busy";
}

export function runnerOnline(runner: SeenRunner, now: number): boolean {
  const seen = runner.metrics?.reportedAt;
  return runner.status !== "revoked" && seen !== undefined && now - seen <= RUNNER_OFFLINE_MS;
}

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
        const { runners } = (await response.json()) as { runners: Runner[] };
        if (at !== token) return;
        const known = runners.filter((runner) => runner.status !== "revoked");
        const time = now();
        const online = known.filter((runner) => runnerOnline(runner, time)).length;
        const rows = known.map((runner) => {
          const state = runnerState(runner, time);
          const issue =
            state === "Busy" && runner.running?.length === 1
              ? runner.running[0]?.identifier
              : undefined;
          return { id: runner.id, name: runner.name, state, slots: runner.slots, issue };
        });
        changed(known.length > 0 ? { online, total: known.length, rows } : null);
      } catch (error) {
        journalCaught(error, "runnerPresence.refresh", null);
      }
    },
  };
}
