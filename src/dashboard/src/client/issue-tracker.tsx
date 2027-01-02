import { ChevronDown, ArrowDown } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import type {
  IssueDetailResponse,
  Means,
  StatusActivity,
  StatusItem,
  StatusQuestion,
  StatusRun,
  WorkStatusStep,
} from "../contract";
import {
  MEANING,
  fullTime,
  roundWords,
  statusLine,
  statusNotes,
  statusTimes,
  stepNotes,
  type Tone,
} from "./meaning";
import { descriptionBlocks } from "./issue-details";
import { routeHref } from "./route";
import { StatusGlyph } from "./ui/design";

export type ViewStatus = { tone: Tone; label: string; detail?: string; href?: string };

export function progressHeader({ issue }: IssueDetailResponse): ViewStatus {
  if (issue.archivedAt) return { tone: "mute", label: "Archived" };
  const { label, tone } = MEANING[issue.status.means];
  return { tone, label, detail: statusLine(issue.status) };
}

type Timed = Parameters<typeof statusTimes>[0];
const Times = ({ status, now }: { status: Timed; now: string }) =>
  statusTimes(status, now).map(({ at, text }) => (
    <time key={text} dateTime={at} title={fullTime(at)}>
      {text}
    </time>
  ));

function Step({ step, here, now }: { step: WorkStatusStep; here: boolean; now: string }) {
  const { id, means, title, line } = step;
  return (
    <li data-step={id} data-means={means} aria-current={here ? "step" : undefined}>
      <StatusGlyph state={means} glyphOnly />
      <span className="work-step-title">{title}</span>
      <span className="work-step-line">
        {line !== MEANING[means].label && <span>{line}</span>}
        {stepNotes(step).map((note) => (
          <span key={note}>{note}</span>
        ))}
        <Times status={step} now={now} />
      </span>
    </li>
  );
}

const HALTED: ReadonlySet<Means> = new Set(["paused", "cancelled"]);
const haltReason = ({ timeline }: StatusItem) =>
  timeline?.findLast(({ event }) => event === "pause" || event === "cancel")?.reason;

type ProgressOptions = {
  question?: StatusQuestion | undefined;
  jump?: { target: string; label: string } | undefined;
  stagesKey: string;
  stagesOpen: boolean;
};

function Progress({
  snapshot,
  options,
}: {
  snapshot: IssueDetailResponse;
  options?: ProgressOptions | undefined;
}) {
  const { issue, statusParts, generatedAt: now } = snapshot;
  const { status, blockers } = issue;
  const { steps, rounds } = statusParts;
  const question = options?.question;
  const note = statusParts.detail ?? (HALTED.has(status.means) ? haltReason(issue) : null);
  const detail = question && (note === question.body || note === question.title) ? null : note;
  const { tone } = MEANING[status.means];
  const notes = statusNotes(status);
  const stages = steps.length > 0 || rounds.length > 0;
  const foldDetail = !!detail && (detail.length > 160 || detail.includes("\n"));
  const toggle = options && (stages || foldDetail);
  const compact =
    steps.length > 0 &&
    steps.length <= 5 &&
    steps.every((step) => step.title.length <= 30) &&
    steps.reduce((n, step) => n + step.title.length, 0) <= 78;
  const action = status.act?.kind === "open-work" ? null : status.act;
  const showStep = toggle && compact && steps.some((step) => step.id === status.step?.id);
  return (
    <section
      className="work-progress"
      aria-label="Issue progress"
      data-means={status.means}
      data-tone={tone}
    >
      <div className="work-progress-summary">
        <span className="work-progress-icon" title={MEANING[status.means].label}>
          <StatusGlyph state={status.means} glyphOnly />
        </span>
        <div className="work-progress-copy">
          <h2 role="status">{showStep ? status.line : statusLine(status)}</h2>
          <p>
            {notes.length > 0 && <span>{notes.join(" · ")}</span>}
            <Times status={status} now={now} />
          </p>

          {status.means === "waiting" && blockers.length > 0 && (
            <p>
              {blockers.map((id) => (
                <a key={id} href={routeHref({ view: "issues", id })}>
                  {id}
                </a>
              ))}
            </p>
          )}
        </div>
        {toggle && (
          <button
            type="button"
            className="issue-link-button work-stages-toggle"
            id="issue-stages-toggle"
            aria-label={stages ? "Issue stages" : "Status details"}
            aria-controls="issue-stages"
            aria-expanded={options.stagesOpen}
            data-action="section-toggle"
            data-item={options.stagesKey}
            data-attempt="1"
            data-open={options.stagesOpen}
          >
            {compact && (
              <span className="work-step-strip">
                {steps.map((step) => (
                  <span
                    key={step.id}
                    data-tone={MEANING[step.means].tone}
                    data-current={step.id === status.step?.id || undefined}
                  >
                    <StatusGlyph state={step.means} glyphOnly />
                    {step.title}
                  </span>
                ))}
              </span>
            )}
            <span className="work-stages-label">{stages ? "Steps" : "Status details"}</span>
            <ChevronDown size={15} aria-hidden="true" />
          </button>
        )}
        {action && (
          <a className="btn compact" href={action.href}>
            {action.label}
          </a>
        )}
        {options?.jump && (
          <button
            type="button"
            className="issue-link-button work-progress-jump"
            data-issue-jump={options.jump.target}
          >
            {options.jump.label}
            <ArrowDown size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      {detail && !foldDetail && (
        <div className="work-progress-detail">{descriptionBlocks(detail)}</div>
      )}
      {(stages || foldDetail) && (
        <div id="issue-stages" hidden={toggle && !options.stagesOpen}>
          {steps.length > 0 && (
            <ol aria-label="Steps">
              {steps.map((step) => (
                <Step key={step.id} step={step} here={step.id === status.step?.id} now={now} />
              ))}
            </ol>
          )}
          {rounds.length > 0 && (
            <div className="work-rounds">
              <h3>Rounds</h3>
              <ol aria-label="Rounds">
                {rounds.map((round, index) => {
                  const { number, cause, result } = roundWords(round);
                  return (
                    <li key={index} data-round={round.cause} data-outcome={round.outcome ?? "open"}>
                      <span>{number}</span>
                      <span>{cause}</span>
                      <span>{result}</span>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}
          {detail && foldDetail && (
            <div className="work-progress-detail">{descriptionBlocks(detail)}</div>
          )}
        </div>
      )}
    </section>
  );
}

export const issueProgress = (snapshot: IssueDetailResponse, options?: ProgressOptions) =>
  renderToStaticMarkup(<Progress snapshot={snapshot} options={options} />);

export function hasConversation(
  snapshot: IssueDetailResponse,
  run?: StatusRun,
  transcript: readonly StatusActivity[] = [],
) {
  return !!(
    run?.activity?.some((a) => a.kind !== "system") ||
    transcript.length ||
    snapshot.questions.length ||
    snapshot.session?.activities.length ||
    snapshot.session?.questions.length
  );
}
