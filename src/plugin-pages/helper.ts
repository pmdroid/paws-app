import type { PluginPageHelper } from "../dashboard";
import {
  pluginPageRowSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type LatestHelperRun,
  type StoredPluginRow,
} from "../db";
import { startHelperRun, type HelperStop } from "../extensions";
import type { PageAccess } from "./press";
import { NO_ROW, PageProblem, type OpenPage, type PageOptions, type Reader } from "./read";

const STOPPED: Readonly<Record<HelperStop, string>> = {
  off: "Background helpers aren't ready. An admin sets them up in the settings under Background helpers.",
  plugin_off: "The plugin is off, or its settings aren't finished.",
  limit: "The monthly limit of the background helpers is reached.",
  daily_limit: "This plugin already asked its helper 20 times today. It can go on tomorrow (UTC).",
  time: "The helper took too long.",
  tokens: "The helper read more than one run may read.",
  invalid_answer: "The model's answer didn't have the form that the plugin needs.",
  unavailable: "The model couldn't be reached.",
  interrupted: "Paws stopped while the helper was running.",
  changed: "The row changed while the helper was reading it.",
  failed: "The plugin couldn't use the helper.",
};

/* Why: What a run says counts for the row as the run read it. After a change it's an old story. */
export function helperView(
  run: LatestHelperRun | undefined,
  row: Pick<StoredPluginRow, "revision">,
): PluginPageHelper | null {
  if (!run) return null;
  if (run.active) return { state: "running", message: "The helper is reading this." };
  if (run.state === "done" || run.revision !== row.revision) return null;
  const reason = run.state === "stopped" ? run.reason : "interrupted";
  const message = STOPPED[reason as HelperStop] ?? STOPPED.failed;
  return { state: "stopped", message };
}

/* Security: Only for a person who may open this row. The limits of a run are the same as for the plugin's own start. */
export async function askHelperAgain(
  { store, extensions }: PageOptions,
  open: OpenPage,
  reader: Reader,
  { principal: { workspaceId, userId } }: PageAccess,
  id: number,
) {
  const { installed, of } = open;
  const { row, member } = await store.run(function* (q) {
    return {
      row: yield* pluginPageRowSteps(q, of, reader, id),
      member: yield* workspaceMemberSteps(q, workspaceId, userId),
    };
  });
  if (!workspaceMemberUsable(member))
    throw new PageProblem("no_access", "You no longer have access to this workspace.");
  if (!row) throw new PageProblem("no_row", NO_ROW);
  if (installed.extension.helper?.reads !== of.collection)
    throw new PageProblem("refused", "This plugin has no helper for this row.");
  if (typeof (await extensions.ready(workspaceId, installed)) === "string")
    throw new PageProblem("refused", STOPPED.plugin_off);
  const owner = { workspaceId, package: installed.package, plugin: of.plugin };
  await startHelperRun(store, owner, {
    collection: of.collection,
    scope: row.scope,
    key: row.rowKey,
  });
}
