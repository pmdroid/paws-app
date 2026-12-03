import { z } from "zod";
import { ulid } from "../core";
import {
  costExportRunsSteps,
  costExportWorkspacesSteps,
  enqueueJobOnce,
  finishCostExportSteps,
  firstWorkspaceIdSteps,
  startCostExportSteps,
  type Db,
  type JobLoop,
} from "../db";
import { localRequest, readJson, sameToken } from "../settings";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { DAY_MS, dayString, writeCostFile } from "./parquet";
import {
  costObjects,
  publicSettings,
  readCostSettings,
  safeError,
  updateCostSettings,
  type CostSettings,
} from "./settings";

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
  settings: CostSettings,
  trigger: "schedule" | "manual",
  { from, to }: { from: number; to: number },
  objects = costObjects,
  now = Date.now,
) {
  const exportedAt = new Date(now());
  const startedAt = exportedAt.getTime();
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
    const bucket = objects(settings);
    for (let time = from; time <= to; time += DAY_MS) {
      for (const table of ["agent_usage", "infra_cost"] as const) {
        const key = `${settings.prefix}/${table}/dt=${dayString(time)}/part-0.parquet`;
        const upload = (file: Bun.BunFile) => bucket.write(key, file);
        result.rows += await writeCostFile(store, table, workspaceId, time, exportedAt, upload);
        result.files++;
      }
    }
  } catch (error) {
    result.error = safeError(error, settings);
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

export async function registerCostExport(
  store: Db,
  jobs: Pick<JobLoop, "register">,
  home: string,
  now = Date.now,
  objects = costObjects,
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
  jobs.register(JOB, async (job) => {
    await enqueue(now() + 1);
    const { day } = job.payload as { day: number };
    for (const { id } of await store.run(costExportWorkspacesSteps)) {
      const settings = readCostSettings(home, id);
      const runs = await store.run((q) => costExportRunsSteps(q, id));
      const last = runs.find((run) => run.trigger === "schedule" && run.status !== "running");
      const retry = last?.status === "failed" ? Date.parse(last.fromDay) : day;
      const from = Math.min(day, Math.max(retry, day - 91 * DAY_MS));
      if (settings.enabled)
        await runCostExport(store, id, settings, "schedule", { from, to: day }, objects, now);
    }
  });
  await enqueue(now());
}

export async function handleCostExportRequest(
  request: Request,
  store: Db,
  home: string,
  principal: WorkspacePrincipal | undefined,
  csrfToken: string,
  origin?: string,
  objects = costObjects,
) {
  if (principal ? !isWorkspaceAdmin(principal.role) : !localRequest(request, origin))
    return Response.json({ error: "Workspace administration is required." }, { status: 403 });
  const { pathname: path } = new URL(request.url);
  if (!costExportPath(path) || !methods[path].includes(request.method))
    return new Response(null, { status: 405 });
  if (
    request.method !== "GET" &&
    (!localRequest(request, origin) || !sameToken(request.headers.get("x-paws-csrf"), csrfToken))
  )
    return Response.json({ error: "Request origin or CSRF token is invalid." }, { status: 403 });
  const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
  if (!workspaceId) return Response.json({ error: "Connect Linear first." }, { status: 404 });
  if (path === RUNS)
    return Response.json({ runs: await store.run((q) => costExportRunsSteps(q, workspaceId)) });
  if (path === SETTINGS && request.method === "PUT") {
    const settings = await updateCostSettings(
      home,
      workspaceId,
      await readJson(request).catch(() => null),
    );
    if (settings) return Response.json(settings);
    const error =
      "Invalid S3 settings. Supply the secret key when changing the destination or key ID.";
    return Response.json({ error }, { status: 400 });
  }
  const settings = readCostSettings(home, workspaceId);
  if (path === SETTINGS) return Response.json(publicSettings(settings));
  if (path === CHECK) {
    try {
      const bucket = objects(settings);
      const key = `${settings.prefix}/.probe-${ulid()}`;
      await bucket.write(key, "Paws cost export probe");
      await bucket.delete(key);
      return Response.json({ ok: true });
    } catch (error) {
      return Response.json({ ok: false, error: safeError(error, settings) }, { status: 502 });
    }
  }
  const parsed = range.safeParse(await readJson(request).catch(() => null));
  if (!parsed.success) {
    const error = "Supply an inclusive UTC date range of 1 to 92 days.";
    return Response.json({ error }, { status: 400 });
  }
  const run = await runCostExport(store, workspaceId, settings, "manual", parsed.data, objects);
  return Response.json(run, { status: run.status === "ok" ? 200 : 502 });
}
