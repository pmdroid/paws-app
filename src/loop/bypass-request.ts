import { isAt } from "../core";
import type { AskTeamOption } from "../acp";
import { bypassable, type GateResult } from "../closeout";
import { POLICY_VALID_ID } from "../closeout-spec";
import type { BypassRequest } from "../core";
import {
  getCloseoutProgressSteps,
  getWorkItemSteps,
  itemWorkRunSteps,
  saveCheckpointSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { unavailableHostTool, type HostTools } from "./host-tools";

export const BYPASS_TOOL = "request_bypass";

const MAX_CHECKS = 10;
const MAX_REASON = 1000;

const DEFINITION = {
  name: BYPASS_TOOL,
  description:
    "Ask a person to let a failed Closeout check pass for this task's commit, when the failure isn't caused by your change or you can't fix it. This is the only way to ask: an answer to ask_team never bypasses a check. Commit your work first, call this once with every check that should pass, then end your turn. If only those checks fail on your last commit, a person gets Closeout's bypass card with your reason instead of the failures coming back to you. Nothing is bypassed until they approve it, and only for that commit.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["checks", "reason"],
    properties: {
      checks: {
        type: "array",
        minItems: 1,
        maxItems: MAX_CHECKS,
        items: { type: "string", minLength: 1, maxLength: 200 },
        description: "The ids of the failed checks, as list_checks or Closeout names them.",
      },
      reason: {
        type: "string",
        minLength: 1,
        maxLength: MAX_REASON,
        description: "Why these checks should pass for this commit, with your evidence.",
      },
    },
  },
};

function parsed(args: Record<string, unknown>): BypassRequest | string {
  const { checks, reason } = args;
  if (
    !Array.isArray(checks) ||
    checks.length === 0 ||
    checks.length > MAX_CHECKS ||
    checks.some((check) => typeof check !== "string" || !check.trim())
  )
    return `Pass 1 to ${MAX_CHECKS} check ids in checks.`;
  if (typeof reason !== "string" || !reason.trim() || reason.length > MAX_REASON)
    return `Pass a reason of at most ${MAX_REASON} characters.`;
  return {
    checks: [...new Set(checks.map((check: string) => check.trim()))],
    reason: reason.trim(),
  };
}

function* saveRequestSteps(
  q: Q,
  itemId: string,
  runId: string,
  request: BypassRequest,
): Steps<string | null> {
  const item = yield* getWorkItemSteps(q, itemId, true);
  if (!item || !isAt(item, "agent") || (yield* itemWorkRunSteps(q, item)) !== runId)
    return "This agent turn is no longer running.";
  if (request.checks.includes(POLICY_VALID_ID))
    return `Nobody can bypass ${POLICY_VALID_ID}. Fix the policy.`;
  const known = yield* closeoutCheckIdsSteps(q, itemId);
  const unknown = request.checks.filter((check) => !known.includes(check));
  if (known.length > 0 && unknown.length > 0)
    return `Closeout has no check ${unknown.join(", ")}. Its checks are ${known.join(", ")}.`;
  yield* saveCheckpointSteps(q, itemId, {
    phase: "running",
    ...item.checkpoint,
    bypassRequest: request,
  });
  return null;
}

function* closeoutCheckIdsSteps(q: Q, itemId: string): Steps<string[]> {
  return (yield* getCloseoutProgressSteps(q, itemId))?.steps.map((step) => step.id) ?? [];
}

export function bypassTools(input: { store: Db; itemId: string; runId: string }): HostTools {
  return {
    definitions: [DEFINITION],
    async call(name, args) {
      if (name !== BYPASS_TOOL) return unavailableHostTool(name);
      const request = parsed(args);
      if (typeof request === "string") return { text: request, isError: true };
      const refused = await input.store.transaction((q) =>
        saveRequestSteps(q, input.itemId, input.runId, request),
      );
      if (refused !== null) return { text: refused, isError: true };
      return {
        text: `Noted for ${request.checks.join(", ")}. Commit what you have and end your turn now. If only these checks fail on your last commit, a person decides on Closeout's bypass card. Nothing is bypassed until they approve it.`,
      };
    },
  };
}

/* Why: A check that failed without being named still needs a fix, so the agent gets that round first. */
export function requestedBypass(
  request: BypassRequest | undefined,
  result: GateResult | undefined,
): BypassRequest | undefined {
  const approved = new Set(result?.bypasses?.flatMap(({ checkIds }) => [...checkIds]));
  const failed = (result?.decision?.items ?? []).filter(
    (check) =>
      !approved.has(check.id) &&
      (check.state === "failed" || check.state === "exhausted" || bypassable(check)),
  );
  return request &&
    failed.length > 0 &&
    failed.every((check) => bypassable(check) && request.checks.includes(check.id))
    ? request
    : undefined;
}

/* Why: The agent often asks without a new commit. The failures of that commit are on record, so the card needs no
 * second run of every check.
 */
export function* failuresOnRecordSteps(
  q: Q,
  itemId: string,
  candidate: { base: string; head: string },
): Steps<boolean> {
  const request = (yield* getWorkItemSteps(q, itemId))?.checkpoint?.bypassRequest;
  if (!request) return false;
  const round = yield* getCloseoutProgressSteps(q, itemId, candidate.head);
  if (!round?.decision || round.base !== candidate.base) return false;
  const failed = round.steps.filter(({ state }) => state === "failed" || state === "exhausted");
  return failed.length > 0 && failed.every(({ id }) => request.checks.includes(id));
}

const BYPASSES = new Set(["bypass", "waive", "override"]);
const SKIPS = new Set(["skip", "ignore"]);
const AROUND = new Set(["the", "for", "this", "failed", "failing", "and", "now", "anyway", "once"]);
const GENERIC = new Set(["check", "checks", "closeout"]);

function offersBypass(option: string, ids: ReadonlySet<string>): boolean {
  const words = option.toLowerCase().match(/[a-z0-9][a-z0-9:._-]*/g) ?? [];
  const names = (word: string) => ids.has(word) || GENERIC.has(word);
  if (!words.some(names)) return false;
  return (
    words.some((word) => BYPASSES.has(word)) ||
    (words.some((word) => SKIPS.has(word)) &&
      words.every((word) => names(word) || SKIPS.has(word) || AROUND.has(word)))
  );
}

/* Invariant: A person's answer to an agent never bypasses a check, so a question must not offer one. */
export async function refusedBypassOffer(
  store: Db,
  itemId: string,
  options: readonly AskTeamOption[],
  toolOffered: boolean,
): Promise<string | null> {
  if (options.length === 0) return null;
  const ids = new Set(
    (await store.run((q) => closeoutCheckIdsSteps(q, itemId))).map((id) => id.toLowerCase()),
  );
  const offered = options.some((option) =>
    (typeof option === "string" ? [option] : [option.label ?? "", option.value]).some((text) =>
      offersBypass(text, ids),
    ),
  );
  if (!offered) return null;
  return [
    "Question not posted: an answer to it can't bypass a check.",
    toolOffered
      ? `Call ${BYPASS_TOOL} with the check's id and your reason instead, and a person decides on Closeout's bypass card.`
      : "Ask again without that option.",
  ].join(" ");
}
