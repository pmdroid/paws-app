import { ulid } from "../core";
import {
  costExportRunsSteps,
  lastScheduledCostExportSteps,
  enqueueJobOnce,
  finishCostExportSteps,
  listWorkspaceIds,
  startCostExportSteps,
  type Db,
  type JobLoop,
} from "../db";
import { journal, journalCaught } from "../journal";
import { pluginSettingsRowSteps, readPluginSettingsSteps } from "../plugin-settings";
import type { Exporter, PluginActionResult, PluginActions, PluginFact } from "../plugins";
import { COST_EXPORT_TIMEOUT_MS, DAY_MS, dayString, exportCostFile } from "./rows";

export type CostExportStorage = {
  bucket: string;
  client: Pick<Bun.S3Client, "write" | "delete">;
  redact: (message: string) => string;
};

const PREFIX = "paws/costs";
const NEEDS_S3 = "Cost export needs S3 storage: set PAWS_S3_* or Workspace › Storage.";

function safeError(error: unknown, storage: CostExportStorage) {
  return storage
    .redact(error instanceof Error ? error.message : "Cost export failed.")
    .slice(0, 2048);
}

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

/* Why: Without a running exporter, what an admin switched on in ours still says that the export has stopped. */
export async function costExportOn(
  store: Db,
  exporter: Exporter | null,
  workspaceId: string,
): Promise<boolean> {
  const { values } = await store.run((q) =>
    exporter
      ? readPluginSettingsSteps(q, { definition: exporter.definition, workspaceId })
      : pluginSettingsRowSteps(q, "exporter:parquet", workspaceId),
  );
  return { ...exporter?.definition.settings?.defaults, ...values }.enabled === true;
}

export async function costExportEnabled(store: Db, exporter: Exporter | null): Promise<boolean> {
  for (const id of await listWorkspaceIds(store))
    if (await costExportOn(store, exporter, id)) return true;
  return false;
}

export async function registerCostExport(
  store: Db,
  jobs: Pick<JobLoop, "register">,
  storage: CostExportStorage | null,
  running: () => Exporter | null,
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
  if (!running() && (await costExportEnabled(store, null)))
    journal(
      "The cost export has stopped: its plugin isn't running. Install @pmdroid/paws-plugin-cost-export under Workspace › Plugins.",
    );
  jobs.register(
    JOB,
    async (job, context) => {
      await enqueue(now() + 1);
      const exporter = running();
      if (!storage || !exporter) return;
      const { day } = job.payload as { day: number };
      for (const id of await listWorkspaceIds(store)) {
        context.signal.throwIfAborted();
        if (!(await costExportOn(store, exporter, id))) continue;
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
    },
    60 * 60_000,
  );
  await enqueue(now());
}

const STATUS = { running: "Running", ok: "Succeeded", failed: "Failed" };

function runFact(run: Awaited<ReturnType<typeof runCostExport>>): PluginFact {
  const { fromDay, toDay, trigger, status, rows, files, error } = run;
  const days = fromDay === toDay ? fromDay : `${fromDay} to ${toDay}`;
  const counts = status === "ok" ? `, ${rows} rows in ${files} files` : "";
  return {
    name: `${trigger === "manual" ? "Run now" : "Daily"}, ${days}`,
    text: `${STATUS[status]}${counts}${error ? `: ${error}` : ""}`,
  };
}

const message = (text: string): PluginActionResult => ({ kind: "message", text });

/* Why: Core has the rows, the storage and the run history, so it answers the buttons `check` and `run` of a cost exporter and shows the latest runs. */
export function costExportButtons(
  store: Db,
  storage: CostExportStorage | null,
  exporter: Exporter,
  now = Date.now,
  waitMs = 15_000,
): Required<PluginActions> {
  const running = new Set<string>();

  async function check(target: CostExportStorage): Promise<PluginActionResult> {
    const answer = (state: "working" | "unreachable", text: string) =>
      ({ kind: "status", state, facts: [{ name: "Storage", text }] }) as const;
    try {
      const key = `${PREFIX}/.probe-${ulid()}`;
      await target.client.write(key, "Paws cost export probe");
      await target.client.delete(key);
      return answer("working", "S3 connection successful.");
    } catch (error) {
      return answer("unreachable", safeError(error, target));
    }
  }

  async function run(target: CostExportStorage, workspaceId: string, days: number) {
    if (running.has(workspaceId))
      return message("An export is still running. Its result shows under the latest runs.");
    running.add(workspaceId);
    const to = midnight(now()) - DAY_MS;
    const range = { from: to - (days - 1) * DAY_MS, to };
    const work = runCostExport(store, workspaceId, target, "manual", range, now, exporter)
      .then(({ status, rows, files, error }) =>
        message(
          status === "ok"
            ? `Exported ${rows} rows in ${files} files.`
            : `The export failed: ${error}`,
        ),
      )
      .catch((error) => {
        journalCaught(error, "cost-export.run", null);
        return message("The export failed. Try again.");
      })
      .finally(() => running.delete(workspaceId));
    // Why: Many days take longer than a button may. The export goes on after the answer.
    const late = Promise.withResolvers<PluginActionResult>();
    const timer = setTimeout(
      () => late.resolve(message("The export is running. Its result shows under the latest runs.")),
      waitMs,
    );
    return Promise.race([work, late.promise]).finally(() => clearTimeout(timer));
  }

  return {
    async runAction(id, context) {
      if (id !== "check" && id !== "run") {
        if (!exporter.runAction) throw new Error("Unknown cost export button.");
        return exporter.runAction(id, context);
      }
      if (!storage)
        return { kind: "status", state: "limited", facts: [{ name: "Storage", text: NEEDS_S3 }] };
      if (id === "check") return check(storage);
      const { days } = context.values;
      return run(storage, context.workspaceId, typeof days === "number" ? days : 1);
    },
    async settingsStatus({ workspaceId }) {
      const runs = await store.run((q) => costExportRunsSteps(q, workspaceId));
      return {
        facts: [
          ...(storage ? [] : [{ name: "Storage", text: NEEDS_S3 }]),
          ...(runs.length ? runs.map(runFact) : [{ name: "Latest runs", text: "No exports yet." }]),
        ],
      };
    },
  };
}
