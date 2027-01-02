import { isAt } from "../work-place";
import { renderToStaticMarkup } from "react-dom/server.browser";
import {
  ArrowRight,
  ChevronDown,
  MessagesSquare,
  Clock3,
  Coins,
  CircleHelp,
  MessageCircleCheck,
  Play,
  CheckCircle2,
  CircleStop,
  RotateCcw,
} from "lucide-react";
import { OVER, type Where } from "../../../core";
import type { IssueDetailResponse, StatusRun, StatusTimeCost } from "../contract";
import { clock24, plainTask } from "./format";
import { causeWords } from "./meaning";
import { stateTitle } from "./state-times";
import { agentCost, vmCost, totalCost, meterDuration } from "./issue-time-cost";

const WORKED: readonly Where[] = ["start", "agent", "closeout"];

export function usageSummary(model: StatusTimeCost, cost: string, turns: number) {
  const { elapsed } = model.issue;
  const states = model.items.find((row) => row.role === "issue")?.states ?? [];
  const work = states.filter((s) => WORKED.includes(s.state)).reduce((n, s) => n + s.ms, 0);
  const duration = states.reduce((n, s) => n + s.ms, 0);
  return renderToStaticMarkup(
    <>
      <span className="digest-values">
        <span>
          <span>
            <Coins />
            Agent spend
          </span>
          <b>
            {cost.startsWith("At least ") ? (
              <>
                <span className="sr-only">At least </span>
                <span>
                  {cost.slice(9)}
                  <span aria-hidden="true">+</span>
                </span>
              </>
            ) : (
              cost
            )}
          </b>
        </span>
        <span>
          <span>
            <MessagesSquare />
            Turns
          </span>
          <b>
            {turns}
            {turns > 0 && turns <= 10 && (
              <span className="turn-marks" aria-hidden="true">
                {Array.from({ length: turns }, (_, i) => (
                  <i key={i} />
                ))}
              </span>
            )}
          </b>
        </span>
        <span>
          <span>
            <Clock3 />
            Elapsed
          </span>
          <b>{elapsed ? meterDuration(elapsed.ms) : "—"}</b>
        </span>
        <ChevronDown className="digest-chevron" />
      </span>
      {duration > 0 && (
        <span className="duration-breakdown">
          <progress
            className="duration-line"
            value={work}
            max={duration}
            aria-label="Active time"
          />
          <span className="duration-labels">
            <span>
              Active <b>{meterDuration(work)}</b>
            </span>
            <span>
              Waiting <b>{meterDuration(duration - work)}</b>
            </span>
          </span>
        </span>
      )}
    </>,
  );
}

const icons = {
  start: Play,
  review: RotateCcw,
  answer: MessageCircleCheck,
  waiting: CircleHelp,
  outcome: CheckCircle2,
  stopped: CircleStop,
  update: Clock3,
};
type Step = {
  kind: keyof typeof icons;
  at: string;
  start: string;
  title: string;
  note: string;
  rows: { at: string; text: string }[];
};
const labels: Record<string, string> = {
  work_started: "Issue queued",
  dispatched: "Agent started",
  turn_ended: "Checks started",
  deferred: "Recovery started",
  recovered: "Agent resumed",
  blocking_question: "Question asked",
  closeout_accepted: "Checks accepted",
  ci_rerun: "CI rerun requested",
};
const outcomes: readonly Where[] = [...OVER, "retry"];

function reviewSummary(first: number, last: number, reason: string | null) {
  const count = last - first + 1;
  return {
    title: count === 1 ? "Review requested changes" : count + " reviews requested changes",
    note: count === 1 ? "Closeout round " + last : "Closeout rounds " + first + "–" + last,
    text:
      "Round " +
      last +
      " · Sent back to the agent" +
      (reason ? " for " + reason.replaceAll("_", " ") : ""),
  };
}

function steps(snapshot: IssueDetailResponse, run?: StatusRun) {
  const item = snapshot.issue;
  const timeline = item.timeline ?? [];
  const began = timeline.find((e) => e.event === "dispatched")?.at ?? run?.startedAt;
  const first = began ?? timeline[0]?.at;
  if (!first) return [];
  const list: Step[] = [];
  function add(kind: Step["kind"], at: string, title: string, note = "", start = at) {
    const step: Step = { kind, at, start, title, note, rows: [] };
    list.push(step);
    return step;
  }
  let current = add(
    "start",
    first,
    began ? (run?.agent || item.agent || "Agent") + " started work" : "Issue queued",
  );
  let round = 0;
  let firstRound = 0;
  let checksAt: string | undefined;
  let checkRow: Step["rows"][number] | undefined;
  let followUps = 0;
  let pullShown = false;
  for (const [i, e] of timeline.entries()) {
    const { at, event, reason } = e;
    let text = labels[event] ?? event.replaceAll("_", " ");
    if (event === "turn_ended") {
      checksAt = at;
      checkRow = { at, text };
      current.rows.push(checkRow);
      continue;
    }
    if (reason === "follow_up") {
      text = "Follow-up queued";
      if (current.kind === "start" && !round) {
        followUps++;
        current.note =
          String(followUps) + (followUps === 1 ? " follow-up queued" : " follow-ups queued");
      } else current = add("update", at, text);
    }
    if (reason === "answer") text = "Answer received";
    if (
      event === "closeout_accepted" ||
      (e.from === "closeout" && (event === "restart" || e.kind === "ask"))
    )
      round++;
    if (event === "restart" && e.from === "closeout") {
      if (current.kind !== "review") {
        firstRound = round;
        if (checkRow) current.rows = current.rows.filter((row) => row !== checkRow);
        current = add("review", at, "", "", checksAt ?? at);
        if (checkRow) current.rows.push(checkRow);
      }
      current.at = at;
      const summary = reviewSummary(firstRound, round, reason);
      current.title = summary.title;
      current.note = summary.note;
      text = summary.text;
      checksAt = undefined;
      checkRow = undefined;
    } else if (e.kind === "ask") {
      const q = snapshot.session?.questions.find(
        (question) => Date.parse(question.askedAt) === Date.parse(at),
      );
      const next = timeline
        .slice(i + 1)
        .find((entry) => entry.from === "answer" && entry.kind !== "ask");
      const answered =
        q?.answeredAt ??
        (next?.reason === "answer" || next?.event === "answered" ? next.at : undefined);
      const waiting = !answered && !next && isAt(item, "answer") && (!q || q.status === "open");
      const question =
        q?.body
          .match(/^[^?]*\?/u)?.[0]
          ?.replace(/^\S+-\d+:\s*/, "")
          .replaceAll("\x60", "") ?? "";
      const note = answered ? q?.answer : question.charAt(0).toUpperCase() + question.slice(1);
      current = add(
        answered ? "answer" : waiting ? "waiting" : "update",
        answered ?? at,
        answered
          ? "Question answered"
          : waiting
            ? "Waiting for your answer"
            : q?.status === "cancelled"
              ? "Question cancelled"
              : "Question asked",
        note ||
          (reason === "link:rounds"
            ? "Review findings"
            : reason?.replace(/^link:/, "").replaceAll("_", " ")) ||
          "",
        at,
      );
      checksAt = undefined;
      checkRow = undefined;
    } else if (event === "closeout_accepted") {
      if (checkRow) current.rows = current.rows.filter((row) => row !== checkRow);
      current = add("outcome", at, "Closeout accepted", "Closeout round " + round, checksAt ?? at);
      if (checkRow) current.rows.push(checkRow);
      checkRow = undefined;
      checksAt = undefined;
      current.rows.push({ at, text });
      if (item.pr && !pullShown) {
        pullShown = true;
        const opened = run?.activity.find((line) => line.text.includes(item.pr!.url))?.at ?? at;
        current = add("outcome", opened, "Opened pull request #" + item.pr.number);
        current.rows.push({ at: opened, text: item.pr.url });
      }
      continue;
    } else if (outcomes.includes(e.to) && e.from !== e.to) {
      current = add(
        e.to === "merged" || e.to === "finished" ? "outcome" : "stopped",
        at,
        stateTitle(e.to),
        reason?.replaceAll("_", " ") ?? "",
      );
    } else if (event === "restart" && reason !== "follow_up" && e.from !== "answer") {
      if (reason === "ci" || reason === "conflict") {
        text = causeWords(reason);
        current = add("update", at, text, "Returned to the agent");
      } else
        current = add("update", at, "Returned to the agent", reason?.replaceAll("_", " ") ?? "");
    }
    current.rows.push({ at, text });
  }
  // Why: Attach each activity to just one milestone, even when the answer came later.
  const ranges = list.toSorted((a, b) => Date.parse(a.start) - Date.parse(b.start));
  let cursor = 0;
  for (const line of (run?.activity ?? []).toSorted(
    (a, b) => Date.parse(a.at) - Date.parse(b.at),
  )) {
    while (ranges[cursor + 1] && Date.parse(ranges[cursor + 1]!.start) <= Date.parse(line.at))
      cursor++;
    ranges[cursor]!.rows.push({ at: line.at, text: plainTask(line.text) });
  }
  return list.reverse().sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
function Milestone({ step, id }: { step: Step; id: string }) {
  const Icon = icons[step.kind];
  const rows = step.rows.toReversed().sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const heading = (
    <>
      <span>
        {step.title}
        {rows.length > 0 && <ChevronDown className="digest-chevron" />}
      </span>
      <time dateTime={step.at} title={step.at}>
        {clock24(step.at)}
      </time>
      {step.note && <small>{step.note}</small>}
    </>
  );
  return (
    <li data-step={step.kind}>
      <span className="digest-symbol">
        <Icon aria-hidden="true" />
      </span>
      {rows.length ? (
        <details id={id}>
          <summary>{heading}</summary>
          <ul data-log={id} data-newest-first="" tabIndex={0} aria-label={step.title}>
            {rows.map((row, i) => (
              <li key={i}>
                <time dateTime={row.at} title={row.at}>
                  {clock24(row.at)}
                </time>
                <span className="tx">{row.text}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : (
        <div className="milestone-heading">{heading}</div>
      )}
      {step.kind === "waiting" && (
        <button type="button" data-action="issue-tab" data-tab="issue">
          Answer <ArrowRight />
        </button>
      )}
    </li>
  );
}
export function runMilestones(snapshot: IssueDetailResponse, run?: StatusRun) {
  const entries = steps(snapshot, run);
  if (!entries.length) return "";
  return renderToStaticMarkup(
    <div className="run-digest">
      <ol className="history-list" aria-label="Run history">
        {entries.map((step, i) => (
          <Milestone
            step={step}
            id={"milestone-" + encodeURIComponent(snapshot.issue.id) + "-" + (entries.length - i)}
            key={i}
          />
        ))}
      </ol>
    </div>,
  );
}

export function usageBreakdown(model: StatusTimeCost) {
  const { agent, vm } = model.issue;
  const states = model.items.find((row) => row.role === "issue")?.states ?? [];
  return renderToStaticMarkup(
    <div className="digest-costs">
      {states.length > 0 && (
        <table aria-label="Usage by phase">
          <thead>
            <tr>
              <th>Phase</th>
              <th>Time</th>
              <th>Turns</th>
              <th>Agent cost</th>
            </tr>
          </thead>
          <tbody>
            {states.map((s) => (
              <tr key={s.state}>
                <td>{stateTitle(s.state)}</td>
                <td>{meterDuration(s.ms)}</td>
                <td>{s.turns || "–"}</td>
                <td>
                  {s.agent.length
                    ? agentCost({
                        amounts: s.agent,
                        status: s.agentUnreported ? "partial" : "reported",
                        turns: s.turns,
                        records: 0,
                        unreported: s.agentUnreported,
                      })
                    : s.agentUnreported
                      ? "Unreported"
                      : "–"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div>
        <span>VM · {meterDuration(vm.runtimeMs)}</span>
        <b>{vmCost(vm)}</b>
      </div>
      <div>
        <span>Agent + VM</span>
        <b>{totalCost(model.issue)}</b>
      </div>
      {agent.status === "partial" && (
        <p>Some usage records have no price. The amount shown is a minimum.</p>
      )}
      <p>
        Waiting includes the queue, recovery and time spent waiting for a reply.{" "}
        {vm.vms > 0 && "VM cost is estimated."}
      </p>
    </div>,
  );
}
