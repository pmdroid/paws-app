import type { WaitReason, WorkItemState } from "../core";
import type { StatusItem, WaitRecord } from "../db";
import type { Numbers } from "./status";
import type { WaitFact } from "./waits";

/* Invariant: The state that saved rows show for one of Paws' four steps, with its facts. The step itself has the words. */
export type OwnState = Readonly<{
  use: string;
  state: string;
  facts: Numbers;
  /* Invariant: The detail of the state doesn't fit now. */
  quiet?: boolean;
}>;
/* Invariant: What a step says in such a state. `outside` is the line that may leave Paws, and `outsideFile` the one of the
 * workflow file, which an admin allows apart. */
export type OwnWords = Readonly<{
  means: "working" | "waiting" | "person" | "result" | "problem";
  line: string;
  outside: string | null;
  outsideFile: string | null;
  detail: string | null;
  facts: Numbers;
}>;

const [IMPLEMENT, CLOSEOUT, MERGE] = ["paws/implement", "paws/closeout", "paws/merge"] as const;
export const PULL = "paws/pull-request";
const own = (use: string, state: string, facts: Numbers = {}): OwnState => ({ use, state, facts });

/* Why: What sent the work back, in the words of somebody who reads "fixes what … found". */
const SOURCES = {
  findings: "the checks",
  ci: "CI",
  review: "a review",
  suggested: "a reviewer",
  follow_up: "somebody",
} as const;

/* Invariant: These stay the words of Paws, because a limit or a restart is no state of the step. */
const OF_PAWS = new Set(["usage_pause", "recovering"]);
function implementing({ agent: name, rounds, tries }: StatusItem, code: string): OwnState | null {
  const agent = name ?? "The agent";
  if (OF_PAWS.has(code)) return null;
  if (code === "tool_wait") return own(IMPLEMENT, "tool", { agent });
  if (code !== "agent_working") return own(IMPLEMENT, "running");
  const reason = rounds.findLast(({ endedAt }) => endedAt === null)?.reason;
  if (reason === "conflict") return own(IMPLEMENT, "conflict", { agent });
  return reason && tries?.round && tries.most !== null
    ? own(IMPLEMENT, "fixing", {
        ...{ agent, source: SOURCES[reason], round: tries.round, most: tries.most },
      })
    : own(IMPLEMENT, "building", { agent });
}

const countOf = ({ checks }: NonNullable<StatusItem["closeout"]>) => ({
  passed: checks.filter(({ state }) => state === "passed").length,
  all: checks.length,
});
function checking({ closeout }: StatusItem): OwnState {
  if (!closeout?.open || !closeout.checks.length) return own(CLOSEOUT, "running");
  const { checks } = closeout;
  const now = checks.find(({ state }) => state === "running");
  const check = now ?? checks.find(({ state }) => state === "pending") ?? checks.at(-1)!;
  const facts = { ...countOf(closeout), check: check.id, note: now?.note ?? "" };
  return { ...own(CLOSEOUT, "checks", facts), quiet: now === undefined };
}

const HOST = "the code host";
function delivering(facts: StatusItem, use: string, host: string): OwnState {
  const { merge, pull, pullNumber } = facts;
  if (use === PULL)
    return pull === "open" && pullNumber !== null
      ? own(PULL, "updating", { number: pullNumber })
      : own(PULL, "running");
  /* Why: With the code host's own queue the call only adds the pull request there. */
  if (!merge || merge.queue || merge.starts === 0) return own(MERGE, "running");
  /* Invariant: Only the first start sends the merge. Each later one looks at what came of it. */
  return merge.starts > 1 || merge.state === "waiting"
    ? own(MERGE, "confirming", { host })
    : own(MERGE, "merging", { number: merge.number });
}

/* Invariant: What the step that the work is at does now, while nothing holds it. Null leaves the line to Paws. */
export function ownState(
  state: WorkItemState,
  facts: StatusItem,
  use: string,
  code: string,
  host: string | null,
): OwnState | null {
  if (state === "queued" || state === "running") return implementing(facts, code);
  if (state === "verifying") return checking(facts);
  return state === "merge_queue" ? delivering(facts, use, host ?? HOST) : null;
}

/* Invariant: The state of the step that one saved wait belongs to. Null for a wait of Paws, and for one that saved too little. */
export function waitState(
  reason: WaitReason,
  fact: WaitFact | null,
  detail: WaitRecord["detail"],
  { pullNumber }: StatusItem,
  host: string | null,
): OwnState | null {
  const at = { host: host ?? HOST };
  if (fact?.code === "host_queue") return own(MERGE, "host_lane", at);
  if (fact?.code === "lane") return own(MERGE, "lane", { ahead: fact.ahead });
  if (fact?.code === "by_hand") return own(MERGE, "by_hand", { ...at, number: fact.number });
  if (fact?.code === "feedback") return own(MERGE, "feedback");
  switch (reason) {
    case "check_hold":
      return typeof detail.checkId === "string"
        ? own(CLOSEOUT, "held", { check: detail.checkId })
        : null;
    case "ci":
      return fact?.code === "checks"
        ? own(MERGE, "ci", { passed: fact.passed, all: fact.total })
        : own(MERGE, "ci_wait");
    case "review":
    case "github_review":
      return pullNumber === null ? null : own(MERGE, "review", { ...at, number: pullNumber });
    case "github_queue":
      return own(MERGE, "host_lane", at);
    case "review_unreadable":
      return own(MERGE, "unread", at);
    case "leaving_queue":
      return own(MERGE, "leaving", at);
    case "branch_update":
      return own(MERGE, "updating");
    case "rate_limit":
      return own(MERGE, "limit", at);
    case "merge_outcome":
      return own(MERGE, "confirming", at);
    default:
      return null;
  }
}

/* Invariant: What a step that is done came to. Null when the saved rows don't show it, such as for work that somebody
 * finished by hand.
 */
export function doneState(facts: StatusItem, state: WorkItemState, use: string): OwnState | null {
  const { closeout, acceptedHead, pull, pullNumber } = facts;
  if (use === IMPLEMENT) return own(IMPLEMENT, "built");
  if (use === PULL)
    return state !== "merged" && pull === "open" && pullNumber !== null
      ? own(PULL, "open", { number: pullNumber })
      : null;
  if (use !== CLOSEOUT || !closeout?.accepted || closeout.head !== acceptedHead) return null;
  const { passed, all } = countOf(closeout);
  return all > 0 && passed === all
    ? own(CLOSEOUT, "passed", { all, commit: closeout.head.slice(0, 7) })
    : null;
}
