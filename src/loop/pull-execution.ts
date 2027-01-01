import { errorSummary, type Clock } from "../core";
import {
  askDeliverySteps,
  isOpenExecution,
  PULL_EXECUTION,
  pullExecutionSteps,
  type Db,
  type PullCame,
  type PullExecution,
  type PullInput,
} from "../db";
import { actHere, canLand, ExecutionTaken, lookHere, type ExecutionKind } from "../executions";
import { RepositoryUnavailableError } from "../git";
import { mayGoOn } from "../merge";
import type { Change, CodeHost } from "../plugins";
import { publishChange, type PublishChangeInput, type PublishChangeResult } from "./publish-change";

const LOOK_AGAIN_MS = 60_000;
const LOOK_MS = 30_000;

const OUTCOMES = { open: "published", merged: "merged", closed: "closed" } as const;

export type PullHostOf = (repository: string) => Pick<CodeHost, "changes" | "bot"> | null;

/* Security: Never opens or updates a pull request. It sees whether the branch has the one that Paws asked for. One that
 * somebody else opened isn't that one, also when it has the same commit.
 */
export function pullKind(options: { hostOf: PullHostOf; now(): number }): ExecutionKind {
  const { hostOf, now } = options;
  return {
    async run({ input, createdAt, deadlineAt }, signal) {
      const { repository, branch, head, number, member } = input as PullInput;
      const host = hostOf(repository);
      const found = await host?.changes.find(repository, branch, { signal });
      const bot = await host?.bot(repository, { signal });
      if (found?.state !== "ready" || bot?.state !== "ready")
        return {
          later: now() + LOOK_AGAIN_MS,
          reason: "Waiting for the code host to show the pull request.",
        };
      /* Security: The code host names no author for some, such as one whose account is deleted. That is never Paws. */
      const openers = [bot.value.login, member ?? ""].map((login) => login.toLowerCase());
      const ours = ({ ref, author, state, ...change }: Change) =>
        ref.number === number ||
        (author !== null &&
          openers.includes(author.login.toLowerCase()) &&
          (change.head.commit === head || (state === "open" && change.createdAt >= createdAt)));
      const own = found.value.filter(ours);
      const change = own.find(({ state }) => state === "open") ?? own[0];
      const opened = change && change.createdAt >= createdAt;
      const wait = opened ? null : canLand(deadlineAt, now());
      if (wait) return wait;
      const came: PullCame = change
        ? { outcome: OUTCOMES[change.state], number: change.ref.number, url: change.url }
        : { outcome: "not_opened" };
      return { result: came };
    },
  };
}

type Around = { store: Db; clock: Pick<Clock, "now">; hostOf: PullHostOf };

/* Invariant: How the last opening or update ended. While one is open, this only looks at what came of it. */
export async function lastPullCall(
  { store, clock, hostOf }: Around,
  itemId: string,
): Promise<PullExecution | null> {
  const read = () => store.run((q) => pullExecutionSteps(q, itemId));
  const call = await read();
  if (!call || !isOpenExecution(call.state)) return call;
  const kind = pullKind({ hostOf, now: () => clock.now() });
  const looked = await lookHere(store, clock, kind, call, AbortSignal.timeout(LOOK_MS));
  const after = await read();
  if (looked && after && !isOpenExecution(after.state)) return after;
  throw new RepositoryUnavailableError("Paws waits to see what came of the last pull request call");
}

/* Why: Paws may have opened it and stopped before it saved the number. The call also names one that it left alone. */
export async function openedByPaws(around: Around, itemId: string, branch: string, number: number) {
  const last = await lastPullCall(around, itemId);
  const came = last?.input.branch === branch ? last.result : null;
  return came?.outcome === "published" && came.number === number;
}

const cameOf = (result: PublishChangeResult): PullCame => {
  if (result.outcome === "published")
    return { outcome: "published", number: result.pull.number, url: result.pull.url };
  return "number" in result
    ? { outcome: result.outcome, number: result.number }
    : { outcome: result.outcome };
};

/* Why: Nothing may be left to change at the code host. A workflow still has to know that this commit has its finished pull
 * request, and not only an early draft.
 */
const saysSo = (last: PullExecution | null, { head, early }: PullInput) =>
  last?.result?.outcome === "published" && last.input.head === head && (early || !last.input.early);

/* Invariant: The only way to push a finished commit and to open or update its pull request. */
export async function publishOnce(
  around: Around,
  branch: string,
  input: Omit<PublishChangeInput, "begin">,
): Promise<PublishChangeResult> {
  const { store, clock } = around;
  const { itemId, repository, head } = input;
  const last = await lastPullCall(around, itemId);
  const number = input.recordedPull ?? input.linkedPull;
  const ask: PullInput = {
    ...{ itemId, repository, branch, head },
    ...(number === undefined ? {} : { number }),
    ...(input.member ? { member: input.member.login } : {}),
    ...(input.early ? { early: true } : {}),
  };
  const act = actHere(store, clock, (q) => askDeliverySteps(q, PULL_EXECUTION, ask, clock.now()));
  let signal: AbortSignal | undefined;
  /* Why: An early draft lets CI check the commit for Closeout, so it comes before anything that a workflow asks after it. */
  const mayOpen = input.early ? undefined : mayGoOn(itemId, { at: "pull", head });
  const begin = async () => (signal = await act.begin(mayOpen));
  try {
    const finished = saysSo(last, ask);
    const { kept, ...change } = input;
    const result = await publishChange({ ...change, ...(finished && kept ? { kept } : {}), begin });
    if (result.outcome === "published" && !signal && !finished) await act.begin();
    await act.end({ result: cameOf(result) });
    return result;
  } catch (error) {
    await act.end({ later: clock.now() + LOOK_MS, reason: errorSummary(error) });
    const waits = error instanceof ExecutionTaken || signal?.aborted;
    throw waits ? new RepositoryUnavailableError(errorSummary(error)) : error;
  }
}
