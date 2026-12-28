import { z } from "zod";
import { ulid } from "../core";
import {
  costExportRunsSteps,
  lastScheduledCostExportSteps,
  enqueueJobOnce,
  finishCostExportSteps,
  firstWorkspaceIdSteps,
  listWorkspaceIds,
  startCostExportSteps,
  type Db,
  type JobLoop,
} from "../db";
import { localRequest, readJson, sameToken } from "../settings";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import type { Exporter } from "../plugins";
import { COST_EXPORT_TIMEOUT_MS, DAY_MS, dayString, exportCostFile } from "./rows";
import {
  legacyCostBucket,
  parseCostSettings,
  readCostSettings,
  saveCostSettings,
} from "./settings";
import { journal, journalCaught } from "../journal";

export type CostExportStorage = {
  bucket: string;
  client: Pick<Bun.S3Client, "write" | "delete">;
  redact: (message: string) => string;
};

const PREFIX = "paws/costs";
const NEEDS_S3 = "Cost export needs S3 storage: set PAWS_S3_* or Workspace › Storage.";
const NEEDS_PLUGIN = "The cost export plugin isn't running.";

function safeError(error: unknown, storage: CostExportStorage) {
  return storage
    .redact(error instanceof Error ? error.message : "Cost export failed.")
    .slice(0, 2048);
}

const SETTINGS = "/api/settings/cost-export";
const CHECK = "/api/settings/cost-export/check";
export const COST_EXPORT_RUN_PATH = "/api/settings/cost-export/run";
const RUNS = "/api/settings/cost-export/runs";
const methods = {
  [SETTINGS]: ["GET", "PUT"],
  [CHECK]: ["POST"],
  [COST_EXPORT_RUN_PATH]: ["POST"],
  [RUNS]: ["GET"],
};
export const costExportPath = (path: string): path is keyof typeof methods =>
  Object.hasOwn(methods, path);

const utcDay = z.iso.date().transform((day) => Date.parse(day));
const range = z
  .strictObject({ from: utcDay, to: utcDay })
  .refine(({ from, to }) => from <= to && to - from < 92 * DAY_MS);

async function runCostExport(
  store: Db,
  workspaceId: string,
  storage: CostExportStorage,
  trigger: "schedule" | "manual",
  { from, to }: { from: number; to: number },
  now = Date.now,
  exporter: Exporter,
  timeoutMs = COST_EXPORT_TIMEOUT_MS,
) {
  const startedAt = now();
  const id = ulid(startedAt);
  await store.run((q) =>
    startCostExportSteps(q, {
      id,
      workspaceId,
      trigger,
      fromDay: dayString(from),
      toDay: dayString(to),
      startedAt,
      status: "running",
    }),
  );
  const result = { files: 0, rows: 0, error: null as string | null };
  try {
    for (let time = from; time <= to; time += DAY_MS) {
      for (const table of ["agent_usage", "infra_cost"] as const) {
        const extension = exporter.costs?.extension ?? "";
        const key = `${PREFIX}/${workspaceId}/${table}/dt=${dayString(time)}/part-0.${extension}`;
        const upload = (file: Blob) => storage.client.write(key, file);
        result.rows += await exportCostFile(
          store,
          exporter,
          table,
          workspaceId,
          time,
          startedAt,
          upload,
          timeoutMs,
        );
        result.files++;
      }
    }
  } catch (error) {
    result.error = safeError(error, storage);
    journal(
      `Cost export with "${exporter.definition.name}" failed for workspace ${workspaceId}: ${result.error}`,
    );
  }
  return store.run((q) =>
    finishCostExportSteps(q, id, {
      ...result,
      finishedAt: now(),
      status: result.error === null ? "ok" : "failed",
    }),
  );
}

const JOB = "cost-export.daily";
const HOUR_MS = 3_600_000;
const midnight = (time: number) => Math.floor(time / DAY_MS) * DAY_MS;

export async function costExportEnabled(store: Db, home: string): Promise<boolean> {
  return (await listWorkspaceIds(store)).some((id) => {
    try {
      return readCostSettings(home, id).enabled;
    } catch {
      return false;
    }
  });
}

export async function registerCostExport(
  store: Db,
  jobs: Pick<JobLoop, "register">,
  home: string,
  storage: CostExportStorage | null,
  exporter: Exporter | null,
  now = Date.now,
  timeoutMs = COST_EXPORT_TIMEOUT_MS,
) {
  async function enqueue(at: number) {
    const cutoff = midnight(at) + HOUR_MS;
    const runAt = at <= cutoff ? cutoff : cutoff + DAY_MS;
    const day = midnight(runAt) - DAY_MS;
    await enqueueJobOnce(store, {
      queue: JOB,
      jobKey: `${JOB}:${day}`,
      payload: { day },
      now: at,
      runAt,
    });
  }
  if (!exporter && (await costExportEnabled(store, home)))
    journal(
      "The cost export has stopped: its plugin isn't running. Install @pmdroid/paws-plugin-cost-export under Workspace › Plugins and restart Paws.",
    );
  jobs.register(JOB, async (job) => {
    await enqueue(now() + 1);
    if (!storage || !exporter) return;
    const { day } = job.payload as { day: number };
    for (const id of await listWorkspaceIds(store)) {
      const settings = readCostSettings(home, id);
      if (!settings.enabled) continue;
      const last = await store.run((q) => lastScheduledCostExportSteps(q, id));
      const resume = last?.status === "ok" ? Date.parse(last.toDay) + DAY_MS : day;
      const from = Math.min(day, last?.status === "failed" ? Date.parse(last.fromDay) : resume);
      await runCostExport(
        store,
        id,
        storage,
        "schedule",
        { from, to: day },
        now,
        exporter,
        timeoutMs,
      );
    }
  });
  for (const id of await listWorkspaceIds(store)) {
    try {
      const bucket = legacyCostBucket(home, id);
      if (bucket && bucket !== storage?.bucket)
        journal(
          `Cost export for workspace ${id} previously used S3 bucket "${bucket}". Move any needed exports from that bucket to the shared storage.`,
        );
    } catch {
      journalCaught("Could not read legacy cost export settings.", "cost-export.startup", null);
    }
  }
  await enqueue(now());
}

export async function handleCostExportRequest(
  request: Request,
  store: Db,
  home: string,
  principal: WorkspacePrincipal | undefined,
  csrfToken: string,
  origin: string | undefined,
  storage: CostExportStorage | null,
  exporter: Exporter | null,
) {
  const local = localRequest(request, origin);
  if (principal ? !isWorkspaceAdmin(principal.role) : !local)
    return Response.json({ error: "Workspace administration is required." }, { status: 403 });
  const { pathname: path } = new URL(request.url);
  if (!costExportPath(path) || !methods[path].includes(request.method))
    return new Response(null, { status: 405 });
  if (
    request.method !== "GET" &&
    (!local || !sameToken(request.headers.get("x-paws-csrf"), csrfToken))
  )
    return Response.json({ error: "Request origin or CSRF token is invalid." }, { status: 403 });
  const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
  if (!workspaceId) return Response.json({ error: "Set up a workspace first." }, { status: 404 });
  if (path === RUNS)
    return Response.json({ runs: await store.run((q) => costExportRunsSteps(q, workspaceId)) });
  if (path === SETTINGS) {
    const runs = exporter
      ? { available: true, plugin: `exporter:${exporter.definition.name}` }
      : { available: false };
    const settings = readCostSettings(home, workspaceId);
    if (request.method === "GET") return Response.json({ ...settings, ...runs });
    const input = parseCostSettings(await readJson(request).catch(() => null));
    if (!input.success)
      return Response.json({ error: "Invalid cost export settings." }, { status: 400 });
    const enabled = input.data.enabled ?? settings.enabled;
    if (enabled && !exporter) return Response.json({ error: NEEDS_PLUGIN }, { status: 409 });
    if (enabled && !storage) return Response.json({ error: NEEDS_S3 }, { status: 400 });
    const saved = await saveCostSettings(home, workspaceId, enabled);
    return Response.json({ ...saved, ...runs });
  }
  if (!exporter) return Response.json({ error: NEEDS_PLUGIN }, { status: 409 });
  if (!storage) return Response.json({ error: NEEDS_S3 }, { status: 400 });
  if (path === CHECK) {
    try {
      const key = `${PREFIX}/.probe-${ulid()}`;
      await storage.client.write(key, "Paws cost export probe");
      await storage.client.delete(key);
      return Response.json({ ok: true });
    } catch (error) {
      return Response.json({ ok: false, error: safeError(error, storage) }, { status: 502 });
    }
  }
  const parsed = range.safeParse(await readJson(request).catch(() => null));
  if (!parsed.success)
    return Response.json({ error: "Supply a UTC date range of 1 to 92 days." }, { status: 400 });
  const run = await runCostExport(
    store,
    workspaceId,
    storage,
    "manual",
    parsed.data,
    Date.now,
    exporter,
  );
  return Response.json(run, { status: run.status === "ok" ? 200 : 502 });
}
export { readCostSettings } from "./settings";
