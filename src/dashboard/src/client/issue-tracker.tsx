import { ChevronDown, ArrowDown } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import type {
  IssueDetailResponse,
  Means,
  StatusActivity,
  StatusItem,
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
  const detail = statusParts.detail ?? (HALTED.has(status.means) ? haltReason(issue) : null);
  const { label, tone } = MEANING[status.means];
  const notes = statusNotes(status);
  return (
    <section
      className="work-progress"
      aria-label="Issue progress"
      data-means={status.means}
      data-tone={tone}
    >
      <div className="work-progress-summary">
        <span className="work-progress-icon">
          <StatusGlyph state={status.means} glyphOnly />
        </span>
        <div className="work-progress-copy">
          <h2 role="status">
            {statusLine(status)}
            {options && (steps.length > 0 || rounds.length > 0) && (
              <button
                type="button"
                className="issue-link-button work-stages-toggle"
                id="issue-stages-toggle"
                aria-label="Issue stages"
                aria-controls="issue-stages"
                aria-expanded={options.stagesOpen}
                data-action="section-toggle"
                data-item={options.stagesKey}
                data-attempt="1"
                data-open={options.stagesOpen}
              >
                <ChevronDown size={16} aria-hidden="true" />
              </button>
            )}
          </h2>
          <p>
            {notes.length > 0 && <span>{notes.join(" · ")}</span>}
            <Times status={status} now={now} />
          </p>
          {detail && <p>{detail}</p>}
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
        {status.act && (
          <a className="btn compact" href={status.act.href}>
            {status.act.label}
          </a>
        )}
        {options?.jump ? (
          <button
            type="button"
            className="issue-link-button work-progress-jump"
            data-issue-jump={options.jump.target}
          >
            {options.jump.label}
            <ArrowDown size={14} aria-hidden="true" />
          </button>
        ) : (
          <span className="work-progress-metric">{label}</span>
        )}
      </div>
      {(steps.length > 0 || rounds.length > 0) && (
        <div id="issue-stages">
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
