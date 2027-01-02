import type { ItemActivityFacts, ItemHold } from "../../../db";
import type { Where } from "../../../core";
import type { DoingPhase, StatusCurrentPhase, StatusDoing } from "../contract";

export const STALL_MS = 30 * 60_000;

const WORKS: readonly Where[] = ["agent", "closeout", "interrupted"];
const SHOWN: readonly Where[] = ["start", "slot", "answer", ...WORKS];

export type DoingInput = {
  where: Where;
  facts: ItemActivityFacts;
  hold: ItemHold | undefined;
  question: string | null;
  phase: DoingPhase | null;
  currentPhase?: Pick<StatusCurrentPhase, "code" | "since"> | undefined;
  lastChange: number;
  now: number;
};

export function doingOf(input: DoingInput): StatusDoing | undefined {
  if (!SHOWN.includes(input.where)) return undefined;
  const doing = baseDoing(input);
  const stalled =
    (doing.kind === "slot" || doing.kind === "idle") &&
    WORKS.includes(input.where) &&
    input.now - input.lastChange >= STALL_MS;
  return stalled ? { ...doing, stalled: true } : doing;
}

function baseDoing({
  where,
  facts,
  hold,
  question,
  phase,
  currentPhase,
  lastChange,
}: DoingInput): StatusDoing {
  const changed = new Date(lastChange).toISOString();
  if (where === "answer")
    return { kind: "person", runners: [], since: changed, ...(question ? { question } : {}) };
  const pause = facts.usagePause;
  if (pause)
    return {
      kind: "paused",
      runners: [],
      since: new Date(pause.pausedAt).toISOString(),
      until: new Date(pause.resumeAt).toISOString(),
      agent: pause.agent,
    };
  if (facts.liveRunner !== null)
    return {
      kind: "running",
      runners: [facts.liveRunner],
      since: null,
      ...(where === "agent" && phase !== null ? { phase } : {}),
    };
  // Why: An item whose issue VM is being set up is assigned to that VM; it isn't waiting for a slot.
  if ((facts.slotWait || hold?.reason === "slot") && currentPhase?.code.startsWith("issue_vm_"))
    return { kind: "vm", runners: [], since: currentPhase.since };
  if (facts.slotWait)
    return {
      kind: "slot",
      runners: [],
      since: new Date(facts.slotWait.since ?? lastChange).toISOString(),
    };
  if (hold?.reason === "slot")
    return {
      kind: "slot",
      runners: [],
      since: new Date(facts.heldSince ?? lastChange).toISOString(),
    };
  if (facts.liveJob) return { kind: "running", runners: [], since: null };
  return { kind: "idle", runners: [], since: changed };
}
