import { esc } from "./format";

/** What a person typed and the last status line, kept across the page's refreshes. */
const drafts = new Map<string, string>();
const statuses = new Map<string, string>();
const sending = new Set<string>();

export function setSessionMessageDraft(itemId: string, message: string | null): void {
  if (message === null) drafts.delete(itemId);
  else drafts.set(itemId, message);
}

export const sessionMessageSending = (itemId: string): boolean => sending.has(itemId);
export const sessionMessageDraft = (itemId: string): string => drafts.get(itemId) ?? "";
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
  const id = esc(itemId);
  const disabled = sending.has(itemId) ? " disabled" : "";
  return `<form class="question-answer" data-session-message="${id}"><label class="field"><span>Message</span><textarea name="message" rows="3" maxlength="10000"${disabled}>${esc(drafts.get(itemId) ?? "")}</textarea></label><div class="row wrap">${send ? `<button class="btn primary" type="submit" name="send" value="message"${disabled}>Send</button>` : ""}${startFresh ? `<button class="btn${send ? "" : " primary"}" type="submit" name="send" value="fresh"${disabled}>Start fresh</button>` : ""}</div><p class="muted" role="status">${esc(statuses.get(itemId) ?? "")}</p></form>`;
}
