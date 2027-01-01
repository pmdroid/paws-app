import { storable } from "../core";
import {
  FINDINGS_ROWS,
  findingRowId,
  findingRowsSteps,
  findingsMovedSteps,
  importFindingRowsSteps,
  linkPluginRowSteps,
  lockPluginRowsSteps,
  newestPluginPackageSteps,
  oldFindingsSteps,
  setFindingsMovedSteps,
  updatePluginRowSteps,
  type Db,
  type FindingRowInput,
  type OldFinding,
  type Steps,
} from "../db";
import { journal } from "../journal";
import type { Collection } from "../plugins";
import { PluginPackageError } from "./manifest";
import { checkRow } from "./rows";

const LISTED = 10;

function decisionOf(old: OldFinding, workspaceId: string) {
  // Security: An issue is named only where the work it came from is.
  const only = old.work.size === 1;
  const from = old.followUp?.itemId;
  const mine = only || (from && old.work.get(workspaceId)?.includes(from));
  const followUp = mine ? old.followUp : null;
  const issue = (only && old.filedIssue) || followUp?.identifier;
  const url = followUp?.identifier === issue ? followUp?.url : null;
  const pressed = old.followUp === null ? "unclear" : old.followUp ? "filed" : "open";
  return {
    status: old.status === "open" ? pressed : old.status,
    ...(old.status === "dismissed" && old.statusReason
      ? { because: storable(old.statusReason, 1000) }
      : {}),
    ...(issue ? { issue: storable(issue, 200) } : {}),
    ...(issue && url ? { issueUrl: storable(url, 2000) } : {}),
  };
}

/* Invariant: The same key and texts as in the event of a review, so a finding that comes up again meets its row. */
const rowOf = (old: OldFinding, workspaceId: string) => ({
  ...{ workspaceId, scope: old.repository },
  key: `${old.review}:${Bun.SHA256.hash(old.dedupeKey, "hex")}`,
  value: {
    explanation: storable(old.text, 1000),
    severity: old.severity,
    location: storable(old.lines ? `${old.path}:${old.lines}` : old.path, 500),
    review: storable(old.review, 200),
    reason: old.why,
    seen: old.lastSeenAt,
    ...decisionOf(old, workspaceId),
  },
});

const statusOf = (value: unknown) => (value as { status?: string }).status;

/* Invariant: Paws' own list of findings becomes the plugin's rows, once and in one transaction. A failure or a difference undoes all of it, so the old list stays in use and the next start tries again. It sends no event and asks no tracker. */
export async function importFindings(
  store: Db,
  row: Record<"package" | "pluginId" | "sha256", string>,
  collections: readonly Collection[],
): Promise<void> {
  if (row.package !== FINDINGS_ROWS.package || row.pluginId !== FINDINGS_ROWS.plugin) return;
  const of = collections.find(({ name }) => name === FINDINGS_ROWS.collection);
  if (!of) throw new PluginPackageError("This version can't keep findings.");
  const done = await store.transaction(function* (q): Steps<{
    rows: number;
    homeless: number;
  } | null> {
    yield* lockPluginRowsSteps(q, row.package);
    if ((yield* newestPluginPackageSteps(q, row.package))?.sha256 !== row.sha256)
      throw new PluginPackageError("The plugin was updated again or removed.");
    if (yield* findingsMovedSteps(q)) return null;
    const old = yield* oldFindingsSteps(q);
    const held = new Map((yield* findingRowsSteps(q)).map((own) => [findingRowId(own), own]));
    const wanted = new Map<string, string>();
    const added: FindingRowInput[] = [];
    const problems: string[] = [];
    for (const finding of old)
      for (const [workspaceId, itemIds] of finding.work) {
        const next = rowOf(finding, workspaceId);
        const id = findingRowId(next);
        const own = held.get(id);
        // Why: The plugin may have saved it already. Then only what people decided in the old list is new.
        const keep = own && (statusOf(own.value) !== "open" || next.value.status === "gone");
        const { status } = next.value;
        const value = own
          ? { ...(own.value as object), ...(keep ? {} : decisionOf(finding, workspaceId)) }
          : next.value;
        const checked = checkRow(of, value);
        wanted.set(id, keep ? (statusOf(own.value) ?? "") : status);
        if ("kind" in checked) {
          problems.push(`${finding.path} (${status}): ${checked.reason}`);
          continue;
        }
        if (own) {
          if (!keep) yield* updatePluginRowSteps(q, own.id, checked.value, finding.lastSeenAt);
          for (const itemId of itemIds) yield* linkPluginRowSteps(q, own.id, itemId);
          continue;
        }
        added.push({
          ...{ ...next, version: of.version, value: checked.value, addedHash: checked.hash },
          ...{ seen: finding.lastSeenAt, itemIds },
        });
      }
    yield* importFindingRowsSteps(q, added);
    const now = new Map((yield* findingRowsSteps(q)).map((own) => [findingRowId(own), own]));
    for (const [id, status] of wanted) {
      const is = now.get(id);
      if (!is || statusOf(is.value) !== status)
        problems.push(`${id}: ${status}, now ${is ? statusOf(is.value) : "missing"}`);
    }
    if (problems.length)
      throw new PluginPackageError(
        `${problems.length} old findings can't be moved, so nothing was changed. ${problems.slice(0, LISTED).join("; ")}`,
      );
    yield* setFindingsMovedSteps(q, wanted.size, Date.now());
    return { rows: wanted.size, homeless: old.filter(({ work }) => !work.size).length };
  });
  if (done)
    journal(
      `findings moved to the plugin: ${done.rows} rows compared${done.homeless ? `, ${done.homeless} findings without a workspace left out` : ""}`,
    );
}
