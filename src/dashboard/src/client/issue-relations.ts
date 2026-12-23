import type { StatusWorkRelations } from "../contract";
import { esc } from "./format";

export const WORK_RELATIONS_API_PATH = "/api/work/relations";
export type RelationsDraft = { dependsOn: string; parentKey: string; version: number };
const drafts = new Map<string, RelationsDraft>();
const notes = new Map<string, string>();
const READY = { ready: "Ready: no open blockers.", finished: "Finished.", cancelled: "Cancelled." };

export const relationsDraft = (id: string): RelationsDraft | null => drafts.get(id) ?? null;
export const setIssueRelationsDraft = (id: string, draft: RelationsDraft): void =>
  void drafts.set(id, draft);
export const clearIssueRelationsDraft = (id: string): void => void drafts.delete(id);
export const setIssueRelationsNote = (id: string, note: string): void =>
  void (note ? notes.set(id, note) : notes.delete(id));

export function renderIssueRelations(
  itemId: string,
  relations: StatusWorkRelations | undefined,
): string {
  if (!relations) return "";
  const draft = relationsDraft(itemId);
  const disabled = relations.canEdit ? "" : " disabled";
  const parentDisabled = !relations.canEdit || relations.parentManaged ? " disabled" : "";
  const parentValue = relations.parentManaged
    ? (relations.parentKey ?? "")
    : (draft?.parentKey ?? relations.parentKey ?? "");
  const ready =
    relations.readiness === "blocked"
      ? `Blocked by ${relations.blocking.join(", ") || "another item"}.`
      : READY[relations.readiness];
  return `<section id="issue-relations" class="issue-line-section issue-relations" aria-labelledby="issue-relations-heading" data-work-relations data-item="${esc(itemId)}" data-version="${draft?.version ?? relations.version}" data-can-edit="${relations.canEdit}" data-current-depends-on="${esc(JSON.stringify(relations.dependsOn))}" data-current-parent-key="${esc(relations.parentKey ?? "")}" data-current-version="${relations.version}"><h2 id="issue-relations-heading">Edit relationships</h2><p class="issue-meta" data-relations-readiness>${esc(ready)}</p>${relations.reason ? `<p class="issue-meta">${esc(relations.reason)}</p>` : ""}<form data-relations-form>
      <label class="field"><span>Blockers</span><textarea id="issue-relations-blockers" name="dependsOn" rows="3" maxlength="4000" placeholder="One work key per line. Empty clears them."${disabled}>${esc(draft?.dependsOn ?? relations.dependsOn.join("\n"))}</textarea></label>
      <label class="field"><span>Parent (optional)</span><input id="issue-relations-parent" name="parentKey" maxlength="200" value="${esc(parentValue)}" placeholder="Work key, or empty to leave the group"${parentDisabled} />${relations.parentManaged ? '<span class="muted">The plan split controls this parent.</span>' : ""}</label><div class="row wrap"><button class="btn" type="submit"${disabled}>Save relationships</button><button class="btn ghost" type="button" data-relations-discard>Discard changes</button></div>
      <p class="muted" role="status" data-relations-status>${esc(notes.get(itemId) ?? "")}</p></form></section>`;
}
