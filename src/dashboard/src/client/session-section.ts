import type { StatusSessionTimeline } from "../contract";
import { esc, plainTask } from "./format";
import { sessionMessageForm } from "./session-message";

/** The Session section shows at most this many entries, newest last. */
export const SESSION_SECTION_LIMIT = 30;

const timestamp = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

const ACTIVITY_LABELS: Record<StatusSessionTimeline["activities"][number]["kind"], string> = {
  thought: "Note",
  action: "Step",
  response: "Update",
  error: "Problem",
};

const QUESTION_LABELS: Record<StatusSessionTimeline["questions"][number]["status"], string> = {
  queued: "Question, waiting to be asked",
  open: "Question, waiting for an answer",
  answered: "Question, answered",
  cancelled: "Question, withdrawn",
};

type Entry = { at: string; order: number; html: string };

function time(at: string): string {
  if (!Number.isFinite(Date.parse(at))) return "";
  return `<time datetime="${esc(at)}">${timestamp.format(new Date(at))}</time>`;
}

function entry(label: string, at: string, body: string): string {
  return `<li><p class="issue-meta"><strong class="font-medium">${esc(label)}</strong> ${time(at)}</p><p class="whitespace-pre-wrap [overflow-wrap:anywhere]">${body}</p></li>`;
}

function questionEntry(question: StatusSessionTimeline["questions"][number]): string {
  const answer =
    question.status === "answered" && question.answer !== null
      ? `<p class="issue-meta mt-1">${esc(question.answeredByName ?? "Someone")} answered${question.answeredAt ? ` ${time(question.answeredAt)}` : ""}</p><p class="whitespace-pre-wrap [overflow-wrap:anywhere]">${esc(plainTask(question.answer))}</p>`
      : "";
  return entry(
    QUESTION_LABELS[question.status],
    question.askedAt,
    esc(plainTask(question.body)),
  ).replace(/<\/li>$/, `${answer}</li>`);
}

function mirrorNote(session: StatusSessionTimeline): string {
  if (session.pawsOnly)
    return "This work has no Linear issue, so its questions and answers stay in Paws.";
  if (!session.mirrorQuestions)
    return "Questions stay in Paws and are not posted to the Linear agent session.";
  return "";
}

/**
 * The item's Paws session: its questions and answers, and what the agent posted there. `form`
 * false leaves out the message box, when the issue page's steer form already takes the message.
 */
export function sessionSection(
  session: StatusSessionTimeline | undefined,
  { form: withForm = true }: { form?: boolean } = {},
): string {
  if (!session) return "";
  const { activities } = session;
  const entries: Entry[] = [
    ...activities.map((activity, index) => ({
      at: activity.at,
      order: index,
      html: entry(ACTIVITY_LABELS[activity.kind], activity.at, esc(plainTask(activity.body))),
    })),
    ...session.questions.map((question, index) => ({
      at: question.askedAt,
      order: activities.length + index,
      html: questionEntry(question),
    })),
  ].toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.order - b.order);
  const note = mirrorNote(session);
  const form =
    withForm && session.messageItemId
      ? sessionMessageForm(session.messageItemId, session.startFresh === true, {
          // Finished native work has no running agent to take a plain message; only Start fresh.
          send: !(session.pawsOnly && session.startFresh === true),
        })
      : "";
  if (!entries.length && !note && !form) return "";
  const shown = entries.slice(-SESSION_SECTION_LIMIT);
  const hidden = entries.length - shown.length;
  return `<section class="issue-line-section" aria-labelledby="issue-session-heading" data-issue-session>
    <h2 id="issue-session-heading">Session</h2>
    ${note ? `<p class="issue-meta" data-session-mirror-note>${esc(note)}</p>` : ""}
    ${hidden > 0 ? `<p class="issue-meta">Showing the latest ${shown.length} of ${entries.length} entries.</p>` : ""}
    ${shown.length ? `<ul role="list">${shown.map((item) => item.html).join("")}</ul>` : `<p class="issue-meta">Nothing has been posted to this session yet.</p>`}
    ${form}
  </section>`;
}
