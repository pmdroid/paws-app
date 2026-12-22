const drafts = new Map<string, string>();
const messages = new Map<string, string>();
const locked = new Set<string>();

export function questionAnswerDraft(questionId: string): string {
  return drafts.get(questionId) ?? "";
}

export function setQuestionAnswerDraft(questionId: string, answer: string | null): void {
  if (answer === null) drafts.delete(questionId);
  else drafts.set(questionId, answer);
}

const choices = new Map<string, string>();

/** The choice a person picked for a question on the issue page, kept across repaints. */
export function questionChoice(questionId: string): string {
  return choices.get(questionId) ?? "";
}

export function setQuestionChoice(questionId: string, choice: string | null): void {
  if (choice === null) choices.delete(questionId);
  else choices.set(questionId, choice);
}

export function questionAnswerMessage(questionId: string): string {
  return messages.get(questionId) ?? "";
}

export function questionAnswerLocked(questionId: string): boolean {
  return locked.has(questionId);
}

export function setQuestionAnswerStatus(questionId: string, message: string, lock: boolean): void {
  messages.set(questionId, message);
  if (lock) locked.add(questionId);
  else locked.delete(questionId);
}

/** Which item each painted question belongs to, so a reply sent on one page shows on the other. */
const targets = new Map<string, { itemId: string; title: string }>();
/** Replies this tab sent, by question, until the person dismisses them. */
const sent = new Map<string, string>();

/** Notes the item and title of a question a page shows with an answer form. */
export function rememberQuestionTarget(question: {
  id: string;
  itemId: string;
  title: string;
}): void {
  targets.set(question.id, { itemId: question.itemId, title: question.title });
}

export function setQuestionAnswerSent(questionId: string, answer: string): void {
  sent.set(questionId, answer);
}

export function forgetQuestionAnswerSent(questionId: string): void {
  sent.delete(questionId);
}

export interface SentReply {
  questionId: string;
  title: string;
  answer: string;
}

/**
 * Replies this tab sent to `itemId`'s questions that are no longer open, oldest first, wherever
 * they were sent from: the item's own page or its parent's split card.
 */
export function sentReplies(itemId: string, open: ReadonlySet<string>): SentReply[] {
  const replies: SentReply[] = [];
  for (const [questionId, answer] of sent) {
    const target = targets.get(questionId);
    if (target?.itemId !== itemId || open.has(questionId)) continue;
    replies.push({ questionId, title: target.title, answer });
  }
  return replies;
}
