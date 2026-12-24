import type {
  LinkAskKind,
  NeedsInputEntry,
  NeedsInputResponse,
  QuestionCard,
  QuestionDetailResponse,
  QuestionListResponse,
  StatusQuestion,
} from "../contract";
import { ago, esc, plainTask, safeHref } from "./format";
import { LINK_ASK_ACTIONS, LINK_ASK_ANCHORS } from "./link-ask";
import { PAGES } from "./navigation";
import {
  questionAnswerDraft,
  questionAnswerLocked,
  questionAnswerMessage,
  rememberQuestionTarget,
} from "./question-answer";
import { routeHref } from "./route";
import { gridRow, groupHeader, keyboardFooter, statusGlyph, toolbar } from "./ui/design-markup";

/** What each link ask waits on, as the list and the rail name it. */
const LINK_ASK_REASONS: Record<LinkAskKind, string> = {
  bypass: "Closeout bypass",
  screenshots: "visual review",
  risk: "risk",
  question: "question",
  rounds: "review rounds",
  rule: "rule break",
  spend: "agent spend budget",
};

/** Asks raised because Paws ran out of attempts or budget, not because the agent has a choice. */
const SPENT_ASKS: readonly LinkAskKind[] = ["bypass", "rounds", "spend"];

const EMPTY =
  "No open questions. Paws asks here when the agent or Closeout needs a person, such as a spent fix budget or a bypass.";

const WAIT_LABELS: Record<NeedsInputEntry["wait"], string> = {
  question: "Answer question",
  rounds: "Decide on review rounds",
  closeout: "Help Closeout",
  start: "Approve start",
  risk: "Review risk",
};

export interface QuestionsView {
  selected: string | null;
  /** The row the keyboard is on while no question is open; the first row when it is not listed. */
  cursor?: string | null;
  /** The waits on work the reader started; null until it loads or when it can't be read. */
  needsInput?: NeedsInputResponse | null;
  list: QuestionListResponse | null;
  detail: QuestionDetailResponse | null;
  missing: boolean;
  error: string | null;
}

type Row =
  | { key: string; question: QuestionCard; wait?: undefined }
  | { key: string; question?: undefined; wait: NeedsInputEntry };

export function renderQuestions(view: QuestionsView): string {
  const now = (view.list ?? view.detail)?.generatedAt ?? "";
  const { mine, others } = questionRows(view);
  const rows = [...mine, ...others];
  const asked =
    view.selected === null || view.missing
      ? undefined
      : (view.detail?.question ??
        view.list?.questions.find((question) => question.id === view.selected));
  const current: Row | undefined =
    view.selected === null
      ? (rows.find((row) => row.key === view.cursor) ?? rows[0])
      : asked && { key: asked.id, question: asked };
  const rail = railContent(view, current, now);
  const open = view.selected !== null && rail !== "";
  return `<div class="questions-page"${rail ? " data-rail" : ""}${open ? " data-open" : ""}>
    <div class="questions-list">${toolbar(
      PAGES.questions.title,
      "",
      `<span class="questions-order">Oldest first</span><a class="questions-back" href="${routeHref({ view: "questions", id: null })}" data-issue-link>All questions</a>`,
      view.list ? tally(rows) : undefined,
    )}<div class="questions-body">${view.list || view.detail || view.missing ? listContent(view, mine, others, current?.key, now) : pending(view.error)}</div></div>
    ${rail && `<aside class="questions-rail" aria-label="Selected question">${rail}</aside>`}
    ${rows.length ? keyboardFooter({ shortcuts: shortcuts(current) }) : ""}</div>`;
}

/** The reader's own waits first, so the work they started is answered first; each part oldest first. */
function questionRows(view: QuestionsView): { mine: Row[]; others: Row[] } {
  const open = new Map(
    (view.list?.questions ?? [])
      .toSorted((left, right) => Date.parse(left.askedAt) - Date.parse(right.askedAt))
      .map((question) => [question.id, question]),
  );
  const mine: Row[] = [];
  for (const wait of view.list === null ? [] : (view.needsInput?.items ?? [])) {
    const question = wait.questionId === null ? undefined : open.get(wait.questionId);
    if (question) open.delete(question.id);
    mine.push(
      question
        ? { key: question.id, question }
        : { key: `wait-${wait.itemId}-${wait.wait}-${wait.askedAt}`, wait },
    );
  }
  return { mine, others: [...open.values()].map((question) => ({ key: question.id, question })) };
}

function tally(rows: readonly Row[]): string {
  const blocking = rows.filter((row) => row.wait || row.question.urgency === "blocking").length;
  return `<div class="questions-tally"><span><b>${rows.length}</b> open</span>${blocking ? `<span class="questions-wait"><b>${blocking}</b> blocking</span>` : ""}</div>`;
}

const COLUMNS = ["", "Issue", "Question", "Why it stopped", "Agent", "Age"]
  .map((name) =>
    name
      ? `<span role="columnheader">${name}</span>`
      : '<span role="columnheader"><span class="sr-only">Status</span></span>',
  )
  .join("");

function listContent(
  view: QuestionsView,
  mine: Row[],
  others: Row[],
  current: string | undefined,
  now: string,
): string {
  if (view.list === null) return "";
  const results = view.needsInput?.results ?? [];
  const recent = results.length
    ? `<section aria-label="Recent results">${groupHeader({ state: "completed", name: "Recent results", count: results.length })}${results
        .map((result) => {
          const state = result.state === "failed" ? "needs_human" : result.state;
          const href = routeHref({ view: "issues", id: result.itemKey });
          return gridRow(
            { className: "result-row" },
            `<span class="questions-id">${esc(result.itemKey)}</span>
 <a href="${href}" data-issue-link>${esc(result.title)}</a>
 ${statusGlyph({ state, ...(result.state === "failed" ? { label: "Failed" } : {}) })}
 <span class="questions-age">${esc(age(new Date(result.endedAt).toISOString(), now))}</span>
 <button type="button" class="btn" data-dismiss-result="${esc(result.itemId)}" aria-label="Dismiss ${esc(result.itemKey)}">Dismiss</button>`,
          );
        })
        .join("")}</section>`
    : "";
  if (!mine.length && !others.length) return recent || `<p class="questions-note">${EMPTY}</p>`;
  const lines = (rows: Row[]) => rows.map((row) => line(row, row.key === current, now)).join("");
  const group = (name: string, rows: Row[]) =>
    rows.length
      ? `<section role="rowgroup">${groupHeader({ state: "awaiting_input", name, count: rows.length })}${lines(rows)}</section>`
      : "";
  const table = (label: string, content: string) =>
    content
      ? `<div role="table" aria-label="${label}">${gridRow({ className: "questions-row", columnHead: true, role: "row" }, COLUMNS)}${content}</div>`
      : "";
  const own = group("Needs your input", mine);
  const rest = mine.length ? group("Other questions", others) : lines(others);
  const list = recent
    ? table("Needs your input", own) + recent + table("Open questions", rest)
    : table("Open questions", own + rest);
  const inLinear = view.list.questions.every(
    (question) => !question.answerable && !question.linkAsk && question.links.length > 0,
  );
  const note = [
    "An answered question leaves this list.",
    inLinear && others.length ? "Answers are given in Linear." : "",
    mine.length ? "Needs your input lists the waits on work you started." : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `${list}<p class="questions-note">${note}</p>`;
}

function age(iso: string, now: string): string {
  return ago(iso, now).replace(/ ago$/, "");
}

function spent(question: QuestionCard): boolean {
  return (
    question.kind === "exhausted" ||
    (question.linkAsk !== undefined && SPENT_ASKS.includes(question.linkAsk.kind))
  );
}

function line(row: Row, selected: boolean, now: string): string {
  const { question, wait } = row;
  const cells = question
    ? {
        state: spent(question) ? ("needs_human" as const) : ("awaiting_input" as const),
        item: question.issue.id,
        label: question.issue.id,
        title: plainTask(question.title),
        href: routeHref({ view: "questions", id: question.id }),
        why: `${question.issue.title} · ${question.linkAsk ? LINK_ASK_REASONS[question.linkAsk.kind] : question.kind}`,
        agent: question.issue.agent,
        askedAt: question.askedAt,
      }
    : {
        state: "awaiting_input" as const,
        item: wait.itemId,
        label: wait.itemKey,
        title: wait.title,
        href: waitHref(wait),
        why: WAIT_LABELS[wait.wait],
        agent: "",
        askedAt: new Date(wait.askedAt).toISOString(),
      };
  return gridRow(
    {
      className: "questions-row",
      selected,
      role: "row",
      ...{ "data-question-row": row.key, "data-question-id": question?.id },
    },
    `<span role="cell">${statusGlyph({ state: cells.state, glyphOnly: true })}</span>
    <span role="cell" class="questions-id"><a href="${routeHref({ view: "issues", id: cells.item })}" data-issue-link>${esc(cells.label)}</a></span>
    <span role="cell" class="questions-title" title="${esc(cells.title)}"><a href="${cells.href}" data-issue-link data-question-open${selected ? ' aria-current="true"' : ""}>${esc(cells.title)}</a></span>
    <span role="cell" class="questions-why${question && spent(question) ? " questions-wait" : ""}" title="${esc(cells.why)}">${esc(cells.why)}</span>
    <span role="cell" class="questions-agent">${esc(cells.agent)}</span>
    <span role="cell" class="questions-age">${esc(age(cells.askedAt, now))}</span>`,
  );
}

function waitHref(wait: NeedsInputEntry): string {
  return wait.questionId === null
    ? routeHref({ view: "issues", id: wait.itemId })
    : routeHref({ view: "questions", id: wait.questionId });
}

function railContent(view: QuestionsView, current: Row | undefined, now: string): string {
  if (view.missing)
    return '<p class="questions-rail-note" role="status">This question is answered, or it is not in your sessions.</p>';
  if (current?.question) return questionDetail(current.question, now);
  if (current?.wait) return waitDetail(current.wait, now);
  if (view.selected === null || view.list === null) return "";
  return view.error === null
    ? '<p class="questions-rail-note" role="status">Loading question…</p>'
    : pending(view.error);
}

function shortcuts(current: Row | undefined): [string, string][] {
  const question = current?.question;
  const linear = question && !question.answerable && !question.linkAsk && question.links.length > 0;
  return [
    ["j k", "move"],
    ["↵", "open"],
    ...(current ? [["a", linear ? "answer in Linear" : "answer"] as [string, string]] : []),
    ["?", "all shortcuts"],
  ];
}

function pending(error: string | null): string {
  if (error !== null)
    return `<div class="questions-note"><p>Questions unavailable</p><p>${esc(error)}</p><button class="btn primary" type="button" data-action="refresh">Retry</button></div>`;
  return '<p class="questions-note" role="status">Loading questions…</p>';
}

/** The question's choices: buttons that send the option when it is answerable here, else a list. */
export function questionOptions(question: StatusQuestion, disabled: string): string {
  return question.options
    .map((option, index) => {
      const selected = index === question.recommendedOption ? " sel" : "";
      const rec =
        index === question.recommendedOption
          ? '<span class="rec tag lin">agent recommends</span>'
          : "";
      return question.answerable
        ? `<button class="opt btn${selected}" type="submit" name="option" value="${esc(option)}"${disabled}><span class="mono dim">${index + 1}</span>${esc(option)}${rec}</button>`
        : `<div class="opt static${selected}"><span class="mono dim">${index + 1}</span>${esc(option)}${rec}</div>`;
    })
    .join("");
}

function detailHead(title: string, item: { id: string; label: string }, facts: string[]): string {
  return `<h2>${esc(title)}</h2><p class="questions-meta"><a class="questions-id" href="${routeHref({ view: "issues", id: item.id })}" data-issue-link>${esc(item.label)}</a>${facts.map((fact) => ` · ${esc(fact)}`).join("")}</p>`;
}

function waitDetail(wait: NeedsInputEntry, now: string): string {
  const asked = ago(new Date(wait.askedAt).toISOString(), now);
  return `<article class="questions-detail">${detailHead(wait.title, { id: wait.itemId, label: wait.itemKey }, [asked])}<div class="questions-actions"><a class="btn primary" href="${waitHref(wait)}" data-question-primary>${WAIT_LABELS[wait.wait]}</a></div></article>`;
}

/**
 * The agent's context as prose and code. Lines without a sentence end or a list mark, such as a
 * path with the code under it or a failing test's output, are code, and so is a fenced block.
 */
export function questionContext(context: string): { prose: string[]; code: string[] } {
  const prose: string[] = [];
  const code: string[] = [];
  for (const [index, part] of context.split(/^```.*$/m).entries()) {
    if (index % 2 === 1) {
      if (part.trim()) code.push(part.replace(/^\n+|\s+$/g, ""));
      continue;
    }
    for (const block of part.split(/\n{2,}/).map((text) => text.trim())) {
      if (!block) continue;
      const lines = block.split("\n");
      const output = !lines.some((text) => /[.?!:]$|^\s*([-*•]|\d+[.)])\s/.test(text));
      (lines.length > 1 && output ? code : prose).push(block);
    }
  }
  return { prose, code };
}

function questionDetail(question: QuestionCard, now: string): string {
  const title = plainTask(question.title);
  const { prose, code } = questionContext(plainTask(question.context));
  const body = plainTask(question.body);
  const said = body.startsWith(title) ? body.slice(title.length).trim() : body;
  const context = [said, ...prose].filter(Boolean);
  const facts = [
    question.claimedBy ? `<div><dt>Claimed</dt><dd>${esc(question.claimedBy)}</dd></div>` : "",
    context.length
      ? `<div><dt>Context</dt><dd>${context.map((text) => `<p>${esc(text)}</p>`).join("")}</dd></div>`
      : "",
  ].join("");
  const head = detailHead(title, { id: question.issue.id, label: question.issue.id }, [
    question.issue.title,
    question.issue.agent,
    ago(question.askedAt, now),
  ]);
  return `<article class="questions-detail" id="q-${esc(question.id)}">${head}${facts && `<dl class="questions-facts">${facts}</dl>`}${code.map((text) => `<pre class="questions-code">${esc(text)}</pre>`).join("")}${questionReply(question)}</article>`;
}

/** The answer form when Paws takes the answer, else the choices, then the ways to answer elsewhere. */
function questionReply(question: QuestionCard): string {
  const disabled = questionAnswerLocked(question.id) ? ' disabled=""' : "";
  const options = question.options.map((option, index) => {
    const recommended =
      index === question.recommendedOption
        ? '<span class="questions-recommended">recommended</span>'
        : "";
    const text = `<span class="questions-number">${index + 1}</span><span>${esc(option)}</span>${recommended}`;
    return question.answerable
      ? `<button class="questions-option" type="submit" name="option" value="${esc(option)}"${disabled}>${text}</button>`
      : `<div class="questions-option">${text}</div>`;
  });
  const choices = options.join("");
  const links = question.links.flatMap((link) => {
    const href = safeHref(link.href);
    return href ? [{ href, label: link.label }] : [];
  });
  const ask = question.linkAsk;
  const decide = ask
    ? `<a class="btn primary" href="${routeHref({ view: "issues", id: question.issue.id })}#${LINK_ASK_ANCHORS[ask.kind]}" data-question-primary>${LINK_ASK_ACTIONS[ask.kind]}</a>`
    : "";
  const elsewhere = links
    .map(({ href, label }, index) => {
      const primary = index === 0 && !ask && !question.answerable;
      return `<a class="btn${primary ? " primary" : ""}" href="${esc(href)}" target="_blank" rel="noopener noreferrer"${primary ? " data-question-primary" : ""}>${esc(label)}</a>`;
    })
    .join("");
  const actions =
    decide || elsewhere ? `<div class="questions-actions">${decide}${elsewhere}</div>` : "";
  if (question.answerable)
    return `${questionAnswerForm(question, choices, disabled)}${links.length ? `<p class="questions-rail-note">Answering here also posts your answer in Linear.</p>` : ""}${actions}`;
  return `${choices && `<div class="questions-options">${choices}</div>`}${actions || '<p class="questions-rail-note">Answer in the source conversation to continue.</p>'}`;
}

/** Choices and a free-text answer, posted through the authorized answer route. */
export function questionAnswerForm(
  question: StatusQuestion,
  options: string,
  disabled: string,
): string {
  rememberQuestionTarget(question);
  const id = esc(question.id);
  const draft = questionAnswerDraft(question.id);
  return `<form class="question-answer" data-question-answer="${id}">${options ? `<div class="opts">${options}</div>` : ""}<label class="field"><span>Or write an answer</span><textarea name="answer" rows="3" maxlength="10000"${disabled}>${esc(draft)}</textarea></label><div class="row wrap"><button class="btn primary" type="submit"${disabled}>Answer</button>${draft ? `<button class="btn" type="button" data-discard-question-answer="${id}">Discard draft</button>` : ""}</div><p class="muted" role="status">${esc(questionAnswerMessage(question.id))}</p></form>`;
}
