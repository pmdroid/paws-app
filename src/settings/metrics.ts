import { isLocalRepository } from "../core";
import type { Db } from "../db";
import { journalCaught } from "../journal";
import {
  METRICS_RETENTION_MS,
  STAGE_WINDOW_MAX_MS,
  readCloseoutLatency,
  readMetricSeries,
  readSlowestDbCalls,
  readStageTimes,
  readStartupTimes,
  type MetricStep,
} from "../metrics";
import { isWorkspaceAdmin } from "../workspace";
import { send, ContractResponseError } from "../http-contract";
import { metricContracts as routes } from "./resources";
import { localRequest } from "./handler";

export const METRICS_PATH = "/api/metrics";
export const METRICS_STAGES_PATH = "/api/metrics/stages";
const MAX_NAMES = 50;
const MAX_MINUTE_RANGE_MS = 24 * 60 * 60_000;

export type MetricsApiOptions = {
  store: Db;
  trustedOrigin?: string;
  role?: string;
  now?: number;
};

function instant(value: string | null, fallback: number): number | null {
  if (value === null || value === "") return fallback;
  const parsed = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function handleMetricsRequest(
  request: Request,
  options: MetricsApiOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== METRICS_PATH && url.pathname !== METRICS_STAGES_PATH) return null;
  const op = url.pathname === METRICS_STAGES_PATH ? routes.stages : routes.metrics;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, { error: "Metrics are only available on the local Paws origin" });
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return send(op, 403, { error: "Only workspace admins can see metrics." });
  if (request.method !== "GET") return send(op, 405, { error: "Method not allowed" });
  const params = url.searchParams;
  if (url.pathname === METRICS_STAGES_PATH) return stagesResponse(params, options);
  const names = [
    ...new Set((params.get("names") ?? "").split(",").map((name) => name.trim())),
  ].filter(Boolean);
  if (names.length === 0 || names.length > MAX_NAMES)
    return send(op, 400, { error: `names must list 1 to ${MAX_NAMES} metric names.` });
  const step = (params.get("step") ?? "minute") as MetricStep;
  if (step !== "minute" && step !== "hour")
    return send(op, 400, { error: "step must be minute or hour." });
  const now = options.now ?? Date.now();
  const to = instant(params.get("to"), now);
  const from = instant(params.get("from"), (to ?? now) - 60 * 60_000);
  if (from === null || to === null || from >= to)
    return send(op, 400, { error: "from and to must be times with from before to." });
  if (to - from > (step === "hour" ? METRICS_RETENTION_MS : MAX_MINUTE_RANGE_MS))
    return send(op, 400, { error: "That range is too long for this step." });
  try {
    return send(op, 200, {
      step,
      from,
      to,
      series: await readMetricSeries(options.store, { names, from, to, step }),
      slowestDatabaseCalls: await readSlowestDbCalls(options.store, { now }),
    });
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    journalCaught(error, "settings.metrics.read", null);
    return send(op, 503, { error: "Metrics could not be read" });
  }
}

async function stagesResponse(
  params: URLSearchParams,
  options: MetricsApiOptions,
): Promise<Response> {
  const now = options.now ?? Date.now();
  const to = instant(params.get("to"), now);
  const from = instant(params.get("from"), (to ?? now) - 24 * 60 * 60_000);
  if (from === null || to === null || from >= to)
    return send(routes.stages, 400, { error: "from and to must be times with from before to." });
  if (to - from > STAGE_WINDOW_MAX_MS)
    return send(routes.stages, 400, { error: "The window can be at most 30 days." });
  const named = params.get("repository");
  const [owner, repo = "", extra] = (named ?? "").split("/");
  if (named && (!owner || extra !== undefined || (!repo && !isLocalRepository(named))))
    return send(routes.stages, 400, { error: "repository must be owner/repo." });
  try {
    const window = {
      from,
      to,
      now,
      ...(owner ? { repository: { owner, repo } } : {}),
    };
    const [report, closeoutLatency, startup] = await Promise.all([
      readStageTimes(options.store, window),
      params.get("closeoutLatency") === "1" ? readCloseoutLatency(options.store, window) : null,
      params.get("startup") === "1" ? readStartupTimes(options.store, window) : null,
    ]);
    return send(routes.stages, 200, {
      from,
      to,
      ...report,
      ...(closeoutLatency ? { closeoutLatency } : {}),
      ...(startup ? { startup } : {}),
    });
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    journalCaught(error, "settings.metrics.stages", null);
    return send(routes.stages, 503, { error: "Stage times could not be read" });
  }
}
