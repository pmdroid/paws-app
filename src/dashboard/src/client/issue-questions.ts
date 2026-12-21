import type { StatusQuestion } from "../contract";
import { esc, linkList, plainTask } from "./format";
import { linkAskCard, linkAskDraft, linkAskSent, setLinkAskDraft } from "./link-ask";
import {
  forgetQuestionAnswerSent,
  questionAnswerDraft,
  questionAnswerLocked,
  rememberQuestionTarget,
  sentReplies,
  setQuestionAnswerDraft,
  type SentReply,
} from "./question-answer";
import { questionAnswerForm, questionOptions } from "./questions";

export interface IssueQuestionsOptions {
  /** Whether the item has a Linear conversation; standalone work has none. */
  linear: boolean;
  /** Work started in Paws with no issue behind it: its starter or an admin decides. */
  sourceless?: boolean;
  /**
   * Every question still open for the item, whichever run it belongs to. A question shown earlier
   * that is no longer here closed. Defaults to the questions shown.
   */
  open?: readonly StatusQuestion[];
}

/** A question this page showed that closed before the person's typed reply was sent. */
interface Closed {
  id: string;
  title: string;
  draft: string;
}

/** The questions each issue page showed on its last paint, by item, with their titles. */
const shown = new Map<string, Map<string, string>>();
/** Replies kept after their question closed elsewhere, by item, until dismissed. */
const closed = new Map<string, Closed[]>();

/** One entry per question, the first kept: a question listed twice is one decision. */
export function uniqueQuestions(questions: readonly StatusQuestion[]): StatusQuestion[] {
  const seen = new Set<string>();
  return questions.filter((question) => {
    if (seen.has(question.id)) return false;
    seen.add(question.id);
    return true;
  });
}

/**
 * Notes questions that left since the last paint. One that left with a typed reply this page did
 * not send was answered elsewhere, such as in Linear, or went stale: keep the reply on the page.
 * `itemId` keys what this page showed: an item's own page uses the item's id.
 */
export function trackQuestions(
  itemId: string,
  questions: readonly StatusQuestion[],
  open: readonly StatusQuestion[],
): void {
  const before = shown.get(itemId);
  const still = new Set(open.map((question) => question.id));
  const now = new Map(questions.map((question) => [question.id, question.title]));
  for (const [id, title] of before ?? []) if (still.has(id) && !now.has(id)) now.set(id, title);
  shown.set(itemId, now);
  if (!before) return;
  for (const [id, title] of before) {
    if (still.has(id) || now.has(id)) continue;
    const draft = (linkAskDraft(id) || questionAnswerDraft(id)).trim();
    const ours = linkAskSent(id) || questionAnswerLocked(id);
    setLinkAskDraft(id, null);
    setQuestionAnswerDraft(id, null);
    if (ours || !draft) continue;
    closed.set(itemId, [
      ...(closed.get(itemId) ?? []).filter((entry) => entry.id !== id),
      {
        id,
        title,
        draft,
      },
    ]);
  }
}

/** Forgets a kept reply, or a sent one, once the person dismissed its note. */
export function dismissClosedQuestion(itemId: string, questionId: string): void {
  forgetQuestionAnswerSent(questionId);
  const left = (closed.get(itemId) ?? []).filter((entry) => entry.id !== questionId);
  if (left.length) closed.set(itemId, left);
  else closed.delete(itemId);
}

function closedNotice(itemId: string, entry: Closed, linear: boolean): string {
  const where = linear
    ? "It was answered elsewhere, such as in Linear, or the agent moved on."
    : "It was answered elsewhere, or the agent moved on.";
  return `<section class="issue-line-section issue-question-closed" data-closed-question="${esc(entry.id)}" role="status"><h2>${esc(entry.title)}</h2><p>This question closed before your reply was sent. ${where} Your reply was not sent:</p><blockquote class="issue-question-draft">${esc(entry.draft)}</blockquote><div class="row wrap"><button class="btn" type="button" data-dismiss-closed-question="${esc(entry.id)}" data-item="${esc(itemId)}">Dismiss</button></div></section>`;
}

/** The typed replies kept under `itemId` from questions that closed before they were sent. */
export function closedQuestionNotices(itemId: string, linear: boolean): string {
  return (closed.get(itemId) ?? []).map((entry) => closedNotice(itemId, entry, linear)).join("");
}

/** A reply this tab sent that its question has since taken, shown until dismissed. */
export function sentReplyNotice(itemId: string, reply: SentReply, lead: string): string {
  return `<section class="issue-line-section issue-question-replied" data-closed-question="${esc(reply.questionId)}" data-replied-question="${esc(reply.questionId)}" role="status"><h2>${esc(plainTask(reply.title))}</h2><p>${esc(lead)}</p><blockquote class="issue-question-draft">${esc(reply.answer)}</blockquote><div class="row wrap"><button class="btn" type="button" data-dismiss-closed-question="${esc(reply.questionId)}" data-item="${esc(itemId)}">Dismiss</button></div></section>`;
}

/** A question asked in words: its prompt, the agent's context, its choices and a free-text answer. */
function questionSection(
  question: StatusQuestion,
  index: number,
  count: number,
  linear: boolean,
): string {
  const id = esc(question.id);
  if (question.answerable) rememberQuestionTarget(question);
  const disabled = questionAnswerLocked(question.id) ? ' disabled=""' : "";
  const options = questionOptions(question, disabled);
  const counter =
    count > 1 ? `<span class="decision-meta">Question ${index + 1} of ${count}</span>` : "";
  const body = plainTask(question.body);
  const prompt = body && body !== question.title ? `<p>${esc(body)}</p>` : "";
  const context = question.context
    ? `<p class="muted">${esc(plainTask(question.context))}</p>`
    : "";
  const links = question.links.length
    ? `<div class="row wrap">${linkList(question.links)}</div>`
    : "";
  const answer = question.answerable
    ? `${questionAnswerForm(question, options, disabled)}${linear && question.links.length ? '<p class="muted">Answering here also posts your answer in Linear.</p>' : ""}`
    : `${options ? `<div class="opts">${options}</div>` : ""}${links || '<p class="muted">Answer in the source conversation to continue.</p>'}`;
  return `<section class="issue-line-section issue-question" id="question-${id}" aria-labelledby="question-title-${id}" data-question="${id}"><h2 id="question-title-${id}">${esc(plainTask(question.title))}</h2>${counter}${prompt}${context}${answer}${question.answerable ? links : ""}</section>`;
}

/**
 * Every pending question and decision for the issue, once each, with what each reply authorizes,
 * plus replies kept from questions that closed before they were sent.
 */
export function issueQuestions(
  itemId: string,
  questions: readonly StatusQuestion[],
  options: IssueQuestionsOptions,
): string {
  const asked = uniqueQuestions(questions);
  const open = options.open ?? asked;
  trackQuestions(itemId, asked, open);
  const plain = asked.filter((question) => !question.linkAsk);
  const cards = asked
    .map((question) =>
      question.linkAsk
        ? linkAskCard(question, { linear: options.linear, sourceless: options.sourceless ?? false })
        : questionSection(question, plain.indexOf(question), plain.length, options.linear),
    )
    .join("");
  const openIds = new Set(open.map((question) => question.id));
  const notices = `${closedQuestionNotices(itemId, options.linear)}${sentReplies(itemId, openIds)
    .map((reply) => sentReplyNotice(itemId, reply, "Your reply was sent:"))
    .join("")}`;
  return cards || notices
    ? `<section id="issue-questions" aria-label="Decisions needed">${notices}${cards}</section>`
    : "";
}
