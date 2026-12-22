import {
  clearTextDrafts,
  onClearTextDrafts,
  readTextDraft,
  writeTextDraft,
  type DraftTarget,
} from "./draft-store";

const messages = new Map<string, string>();
const locked = new Set<string>();

interface QuestionTarget {
  itemId: string;
  title: string;
  sessionId: string;
  revision: string;
  head: string;
}

export interface QuestionTargetInput {
  id: string;
  itemId: string;
  title: string;
  runId?: string | null;
  linkAsk?: { head?: string; kind?: string } | null;
  sessionId?: string;
  revision?: string | number;
}

/** Which item, session, question and revision a painted answer belongs to. */
const targets = new Map<string, QuestionTarget>();

onClearTextDrafts(() => {
  targets.clear();
});

function legacyAnswerTarget(questionId: string): DraftTarget {
  return { form: "answer", itemId: "", targetId: questionId };
}

function answerTarget(questionId: string): DraftTarget | null {
  const target = targets.get(questionId);
  if (!target) return null;
  return {
    form: "answer",
    itemId: target.itemId,
    targetId: questionId,
    sessionId: target.sessionId,
    revision: target.revision,
    head: target.head,
  };
}

export function questionAnswerDraft(questionId: string): string {
  const target = answerTarget(questionId);
  const legacy = legacyAnswerTarget(questionId);
  if (!target) return readTextDraft(legacy);
  const scoped = readTextDraft(target);
  if (scoped !== "") return scoped;
  const unbound = readTextDraft(legacy);
  if (unbound === "") return "";
  writeTextDraft(target, unbound);
  writeTextDraft(legacy, null);
  return unbound;
}

export function setQuestionAnswerDraft(questionId: string, answer: string | null): void {
  const target = answerTarget(questionId);
  const legacy = legacyAnswerTarget(questionId);
  if (answer === null || answer === "") {
    if (target) {
      writeTextDraft(target, null);
      writeTextDraft(legacy, null);
    } else clearTextDrafts("answer", questionId);
    return;
  }
  if (target) {
    writeTextDraft(target, answer);
    writeTextDraft(legacy, null);
  } else writeTextDraft(legacy, answer);
}

/** Explicitly discards the matching answer draft without touching any other draft. */
export function discardQuestionAnswerDraft(questionId: string): void {
  setQuestionAnswerDraft(questionId, null);
}

/** Drops the client's in-memory targets while keeping sessionStorage intact. */
export function resetQuestionAnswerStateForTest(): void {
  targets.clear();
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

/** Replies this tab sent, by question, until the person dismisses them. */
const sent = new Map<string, string>();

/** Notes the item, title and draft scope of a question a page shows with an answer form. */
export function rememberQuestionTarget(question: QuestionTargetInput): void {
  const previous = targets.get(question.id);
  const sessionId =
    question.sessionId !== undefined
      ? question.sessionId
      : question.runId
        ? question.runId
        : (previous?.sessionId ?? "");
  const revision =
    question.revision !== undefined ? String(question.revision) : (previous?.revision ?? "");
  const head =
    question.linkAsk !== undefined ? (question.linkAsk?.head ?? "") : (previous?.head ?? "");
  const changed =
    previous !== undefined &&
    (previous.itemId !== question.itemId ||
      previous.sessionId !== sessionId ||
      previous.revision !== revision ||
      previous.head !== head);
  targets.set(question.id, {
    itemId: question.itemId,
    title: question.title,
    sessionId,
    revision,
    head,
  });
  if (!changed) return;
  clearTextDrafts("answer", question.id);
}

/** Notes the shared context box of a group of questions under its form key. */
export function rememberQuestionGroupTarget(
  key: string,
  questions: readonly QuestionTargetInput[],
): void {
  const first = questions[0];
  if (!first) return;
  const previous = targets.get(key);
  const own = targets.get(first.id);
  rememberQuestionTarget({
    id: key,
    itemId: first.itemId,
    title: key,
    sessionId: previous?.sessionId ?? own?.sessionId ?? first.runId ?? "",
    revision: previous?.revision ?? own?.revision ?? "",
    linkAsk: { head: previous?.head ?? own?.head ?? first.linkAsk?.head ?? "" },
  });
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
