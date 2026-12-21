import {
  auditWorkspaceAccessSteps,
  copyLinearStateToPluginSteps,
  isLinearPluginPathMode,
  linearPluginPathSteps,
  linearWatchSummarySteps,
  setLinearPluginPathSteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import { JsonBodyError, readBoundedJson } from "../webhook-body";
import { LINEAR_PARITY, openParityLines } from "./parity";

export const LINEAR_PATH_SETTINGS_PATH = "/api/settings/linear-path";

const WATCH_WINDOW_MS = 7 * 24 * 60 * 60_000;

/**
 * `GET` reads which path takes the workspace's Linear deliveries, whether the plugin path is ready
 * in this process, what watch mode recorded over the last seven days and the parity list. `PUT`
 * with `{ "mode": "builtin" | "watch" | "plugin" }` sets it. The plugin mode is refused until the
 * plugin path is ready, and setting it copies the Linear state into the plugin's storage again
 * first, in the same transaction. Only an admin reaches this route; the server checks the role.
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
  if (request.method === "GET") {
    const at = now();
    const [setting, watch] = await Promise.all([
      store.run((q) => linearPluginPathSteps(q, workspaceId)),
      store.run((q) => linearWatchSummarySteps(q, { workspaceId, sinceMs: at - WATCH_WINDOW_MS })),
    ]);
    return json({
      ...setting,
      pluginReady: options.pluginReady,
      watch,
      parity: {
        lines: LINEAR_PARITY.length,
        open: openParityLines().map((line) => ({ id: line.id, feature: line.feature })),
      },
    });
  }
  if (request.method !== "PUT") return json({ error: "Method not allowed." }, 405);
  let body: unknown;
  try {
    body = await readBoundedJson(request, 1024);
  } catch (caught) {
    if (!(caught instanceof JsonBodyError) && !(caught instanceof SyntaxError))
      journalCaught(caught, "linear.pluginPathSettings.read", null);
    return json({ error: "Send JSON with a mode." }, 400);
  }
  const mode =
    typeof body === "object" && body !== null ? (body as Record<string, unknown>)["mode"] : null;
  if (!isLinearPluginPathMode(mode))
    return json({ error: "The mode is builtin, watch or plugin." }, 400);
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
    if (mode === "plugin") yield* copyLinearStateToPluginSteps(q, workspaceId, at);
    yield* setLinearPluginPathSteps(q, { workspaceId, mode, changedBy: options.userId, now: at });
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId,
      userId: options.userId,
      action: "linear.path.changed",
      subject: mode,
      now: at,
    });
  });
  return json(await store.run((q) => linearPluginPathSteps(q, workspaceId)));
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}
