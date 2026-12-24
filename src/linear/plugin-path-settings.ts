import {
  auditWorkspaceAccessSteps,
  getWorkspaceSteps,
  clearLinearPluginPathSteps,
  copyLinearStateToPluginSteps,
  effectiveLinearPluginPathSteps,
  isLinearPluginPathMode,
  LINEAR_PATH_ROLLBACK_MS,
  linearWatchSummarySteps,
  linearWorkspaceIdsSteps,
  setLinearPathDefaultSteps,
  setLinearPluginPathSteps,
  type Db,
  type EffectiveLinearPluginPath,
} from "../db";
import { journalCaught } from "../journal";
import { JsonBodyError, readBoundedJson } from "../webhook-body";
import { LINEAR_PARITY } from "./parity";
import { recordEndedLinearSends } from "./plugin-watch-sends";

export const LINEAR_PATH_SETTINGS_PATH = "/api/settings/linear-path";

const WATCH_WINDOW_MS = 7 * 24 * 60 * 60_000;

/**
 * `GET` reads which path takes the workspace's Linear deliveries, whether it is the workspace's
 * own choice or the default every workspace follows, whether the plugin path is ready, what watch
 * mode recorded over the last seven days and the parity list.
 *
 * `PUT { "mode": "builtin" | "watch" | "plugin" | "default" }` sets the workspace's own choice;
 * `"default"` drops it, so the workspace follows the default again. `PUT { "default": … }` sets
 * the default for every workspace that made no choice of its own: setting it to `"plugin"` is the
 * switch of every workspace to the Linear plugin. The old path stays a way back for each workspace
 * for two weeks after that.
 *
 * The plugin mode is refused until the plugin path is ready, and choosing it copies the Linear
 * state into the plugin's storage again first, in the same transaction: for the workspace, or for
 * every workspace with Linear when the default changes. Only an admin reaches this route; the
 * server checks the role.
 */
export async function manageLinearPluginPath(
  request: Request,
  options: {
    store: Db;
    workspaceId: string;
    userId: string;
    pluginReady: boolean;
    now?: () => number;
  },
): Promise<Response> {
  const now = options.now ?? Date.now;
  const { store, workspaceId } = options;
  const listing = async (at: number) =>
    describe(
      await store.run((q) => effectiveLinearPluginPathSteps(q, workspaceId)),
      options.pluginReady,
      at,
    );
  if (request.method === "GET") {
    const at = now();
    if ((await store.run((q) => effectiveLinearPluginPathSteps(q, workspaceId))).mode === "watch")
      await recordEndedLinearSends(store, { workspaceId, now: at }).catch((caught: unknown) =>
        journalCaught(caught, "linear.pluginPathSettings.watchSends", null),
      );
    const [setting, watch] = await Promise.all([
      listing(at),
      store.run((q) => linearWatchSummarySteps(q, { workspaceId, sinceMs: at - WATCH_WINDOW_MS })),
    ]);
    return json({
      ...setting,
      watch,
      parity: { lines: LINEAR_PARITY.length },
    });
  }
  if (request.method !== "PUT") return json({ error: "Method not allowed." }, 405);
  if ((await store.run((q) => getWorkspaceSteps(q, workspaceId)))?.organizationId === null)
    return json({ error: "Workspaces with GitHub sign-in always use the Linear plugin." }, 409);
  let body: unknown;
  try {
    body = await readBoundedJson(request, 1024);
  } catch (caught) {
    if (!(caught instanceof JsonBodyError) && !(caught instanceof SyntaxError))
      journalCaught(caught, "linear.pluginPathSettings.read", null);
    return json({ error: "Send JSON with a mode or a default." }, 400);
  }
  const fields =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const both = "mode" in fields && "default" in fields;
  const setsDefault = "default" in fields;
  const mode = setsDefault ? fields["default"] : fields["mode"];
  if (both || !(isLinearPluginPathMode(mode) || (!setsDefault && mode === "default")))
    return json(
      {
        error:
          "Send a mode of builtin, watch, plugin or default, or a default of builtin, watch or plugin.",
      },
      400,
    );
  if (mode === "plugin" && !options.pluginReady)
    return json(
      {
        error:
          "The Linear plugin path isn't ready in this Paws process, so Linear stays on the built-in path.",
      },
      409,
    );
  const at = now();
  await store.transaction(function* (q) {
    if (setsDefault) {
      if (!isLinearPluginPathMode(mode)) return;
      if (mode === "plugin")
        for (const id of yield* linearWorkspaceIdsSteps(q)) {
          // A workspace that chose its own path keeps it, so only the others are copied.
          const effective = yield* effectiveLinearPluginPathSteps(q, id);
          if (effective.override === null) yield* copyLinearStateToPluginSteps(q, id, at);
        }
      yield* setLinearPathDefaultSteps(q, { mode, changedBy: options.userId, now: at });
    } else if (mode === "default") {
      const fallback = (yield* effectiveLinearPluginPathSteps(q, workspaceId)).default;
      if (fallback.mode === "plugin") yield* copyLinearStateToPluginSteps(q, workspaceId, at);
      yield* clearLinearPluginPathSteps(q, workspaceId);
    } else if (isLinearPluginPathMode(mode)) {
      if (mode === "plugin") yield* copyLinearStateToPluginSteps(q, workspaceId, at);
      yield* setLinearPluginPathSteps(q, { workspaceId, mode, changedBy: options.userId, now: at });
    }
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId,
      userId: options.userId,
      action: setsDefault ? "linear.path.default_changed" : "linear.path.changed",
      subject: String(mode),
      now: at,
    });
  });
  return json(await listing(at));
}

function describe(setting: EffectiveLinearPluginPath, pluginReady: boolean, at: number) {
  const switchedAt = setting.default.mode === "plugin" ? setting.default.changedAt : null;
  const rollbackUntil = switchedAt === null ? null : switchedAt + LINEAR_PATH_ROLLBACK_MS;
  return {
    mode: setting.mode,
    changedBy: setting.override?.changedBy ?? setting.default.changedBy,
    changedAt: setting.override?.changedAt ?? setting.default.changedAt,
    override: setting.override === null ? null : setting.override.mode,
    default: setting.default,
    /** Until when the old path is kept as a way back after the switch, or null before it. */
    rollbackUntil,
    rollbackOpen: rollbackUntil !== null && at < rollbackUntil,
    pluginReady,
  };
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}
