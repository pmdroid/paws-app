import { isIssueSourceRateLimit, journalCaught, untilAborted } from "../core";
import type { IssueCreateRequest, IssueCreateResult, IssueProvider } from "../plugins";

const HOUR_MS = 60 * 60_000;
const CALL_MS = 30_000;
const LOOK_AGAIN_MS = 30_000;

const TITLE_CHARS = 200;
const BODY_CHARS = 20_000;

const cut = (text: string, chars: number) =>
  text.length <= chars ? text : `${text.slice(0, chars - 1).replace(/[\ud800-\udbff]$/, "")}…`;

/* Invariant: No tracker gets a longer text. `end` is always whole. */
export const issueWords = (title: string, body: string, end = "") => ({
  title: cut(title, TITLE_CHARS),
  body: cut(body, BODY_CHARS - end.length) + end,
});

export type CreatedIssue = Extract<IssueCreateResult, { kind: "created" }>;
/* Invariant: `uncertain` means that the tracker may have made the issue and Paws can't find it. A refusal is `sure` when no try of this request can have made one. */
export type NewIssueAnswer =
  | CreatedIssue
  | { kind: "uncertain" }
  | { kind: "refused"; reason: string; sure: boolean };

/* Invariant: `limited` made nothing. `lost` means that the tracker may have made the issue. */
async function ask(
  provider: IssueProvider,
  request: IssueCreateRequest,
): Promise<IssueCreateResult | { kind: "limited" } | { kind: "lost" }> {
  const signal = AbortSignal.timeout(CALL_MS);
  try {
    const result = await untilAborted(signal, () => provider.create!(request, { signal }));
    if (result.kind === "created" && !(result.externalId && result.key && URL.canParse(result.url)))
      throw new Error("The tracker named no issue.");
    return result;
  } catch (error) {
    if (isIssueSourceRateLimit(error)) return { kind: "limited" };
    journalCaught(error, `create tracker issue ${request.id}`);
    return { kind: "lost" };
  }
}

/* Invariant: Needs a provider with `create`. `checkFrom` is null for the first try of a request, and otherwise when that first try began, so this one looks for its issue first. It takes up to three calls of 30 seconds and a wait of 30 seconds. */
export async function sendNewIssue(
  provider: IssueProvider,
  request: IssueCreateRequest,
  checkFrom: number | null,
  {
    now = Date.now,
    wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref()),
  }: { now?: () => number; wait?: (ms: number) => Promise<unknown> } = {},
): Promise<NewIssueAnswer> {
  const check = { ...request, checkSince: (checkFrom ?? now()) - HOUR_MS };
  let sure = checkFrom === null;
  let result = await ask(provider, sure ? request : check);
  for (const pause of sure ? [0, LOOK_AGAIN_MS] : [LOOK_AGAIN_MS]) {
    if (result.kind !== "lost" && result.kind !== "missing") break;
    sure = false;
    if (pause) await wait(pause);
    result = await ask(provider, check);
  }
  if (result.kind === "created") return result;
  if (result.kind === "lost" || result.kind === "missing") return { kind: "uncertain" };
  return {
    kind: "refused",
    reason:
      result.kind === "limited"
        ? "The tracker takes no more requests right now. Ask again later."
        : result.reason,
    sure,
  };
}
