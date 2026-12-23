import { esc } from "./format";
import {
  clearTextDrafts,
  onClearTextDrafts,
  readTextDraft,
  writeTextDraft,
  type DraftTarget,
} from "./draft-store";

/** What a person typed and the last status line, kept across the page's refreshes. */
const statuses = new Map<string, string>();
const sending = new Set<string>();

interface MessageTarget {
  sessionId: string;
}

const targets = new Map<string, MessageTarget>();

onClearTextDrafts(() => {
  targets.clear();
});

function legacyMessageTarget(itemId: string): DraftTarget {
  return { form: "message", itemId: "", targetId: itemId };
}

function messageTarget(itemId: string): DraftTarget | null {
  const target = targets.get(itemId);
  if (!target) return null;
  return {
    form: "message",
    itemId,
    targetId: itemId,
    sessionId: target.sessionId,
  };
}

/** Notes the item session a painted message box belongs to. */
export function rememberSessionMessageTarget(
  itemId: string,
  context: { sessionId?: string } = {},
): void {
  const previous = targets.get(itemId);
  const sessionId = context.sessionId ?? previous?.sessionId ?? "";
  const changed = previous !== undefined && previous.sessionId !== sessionId;
  targets.set(itemId, { sessionId });
  if (!changed) return;
  clearTextDrafts("message", itemId);
}

export function ensureSessionMessageTarget(itemId: string): void {
  if (!targets.has(itemId)) rememberSessionMessageTarget(itemId, {});
}

export function setSessionMessageDraft(itemId: string, message: string | null): void {
  const target = messageTarget(itemId);
  const legacy = legacyMessageTarget(itemId);
  if (message === null || message === "") {
    clearTextDrafts("message", itemId, target?.itemId);
    return;
  }
  if (target) {
    writeTextDraft(target, message);
    writeTextDraft(legacy, null);
  } else writeTextDraft(legacy, message);
}

export function sessionMessageDraft(itemId: string): string {
  const target = messageTarget(itemId);
  const legacy = legacyMessageTarget(itemId);
  if (!target) return readTextDraft(legacy);
  const scoped = readTextDraft(target);
  if (scoped !== "") return scoped;
  const unbound = readTextDraft(legacy);
  if (unbound === "") return "";
  writeTextDraft(target, unbound);
  writeTextDraft(legacy, null);
  return unbound;
}

export const sessionMessageSending = (itemId: string): boolean => sending.has(itemId);
export const sessionMessageStatus = (itemId: string): string => statuses.get(itemId) ?? "";

/** The status line, and whether the message is still on its way. */
export function setSessionMessageStatus(itemId: string, message: string, busy: boolean): void {
  statuses.set(itemId, message);
  if (busy) sending.add(itemId);
  else sending.delete(itemId);
}

/**
 * The message box under the Session section. A message reaches a running agent, answers an open
 * question or starts the conversation helper, the same as a prompt in the Linear agent session.
 */
export function sessionMessageForm(
  itemId: string,
  startFresh: boolean,
  { send = true }: { send?: boolean } = {},
): string {
  ensureSessionMessageTarget(itemId);
  const id = esc(itemId);
  const disabled = sending.has(itemId) ? " disabled" : "";
  const draft = sessionMessageDraft(itemId);
  return `<form class="question-answer" data-session-message="${id}"><label class="field"><span>Message</span><textarea name="message" rows="3" maxlength="10000"${disabled}>${esc(draft)}</textarea></label><div class="row wrap">${send ? `<button class="btn primary" type="submit" name="send" value="message"${disabled}>Send</button>` : ""}${startFresh ? `<button class="btn${send ? "" : " primary"}" type="submit" name="send" value="fresh"${disabled}>Start fresh</button>` : ""}${draft ? `<button class="btn" type="button" data-discard-session-message="${id}">Discard draft</button>` : ""}</div><p class="muted" role="status">${esc(statuses.get(itemId) ?? "")}</p></form>`;
}
