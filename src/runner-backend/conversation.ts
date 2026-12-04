import {
  runnerAccountUnsupportedSteps,
  runnerConversationLaneSteps,
  unfinishedConversationHelpersSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { journalCaught } from "../journal";
import {
  bindingReadinessSteps,
  eligibleRunnersSteps,
  itemOwnerScopeSteps,
  SESSION_GRACE_MS,
} from "../runner-placement";
import type { RunnerHelpers } from "../runner-helpers";
import {
  RunnerHelperResultSchema,
  type RunnerCodingAgent,
  type RunnerHelperResult,
  type RunnerProfile,
} from "../runner-protocol";

type Holder = {
  runnerId: string;
  agent: string;
  sessionId: string;
  runId: string;
  bindingId: string | null;
  model: string | null;
  account?: { accountId: string; bindingId: string };
};

export type ConversationTurn = {
  commandId: string;
  sessionId: string;
  result: RunnerHelperResult | null;
  expired: boolean;
};

export function conversationTurns(options: {
  store: Db;
  helpers: RunnerHelpers;
  holder: (q: Q, itemId: string) => Steps<Holder | undefined>;
  now?: () => number;
  refreshableSteps?: (q: Q, accountId: string) => Steps<boolean>;
}) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const unavailable = new Map<string, { holder: string; since: number }>();

  function* readinessSteps(q: Q, itemId: string, holder: Holder, at: number) {
    const scope = yield* itemOwnerScopeSteps(q, itemId);
    if (!scope) return "unavailable";
    const runners = yield* eligibleRunnersSteps(q, {
      ...scope,
      agent: holder.agent,
      purpose: "work",
      now: at,
    });
    if (!runners.some((runner) => runner.id === holder.runnerId && runner.eligible))
      return "unavailable";
    if (!holder.account) return "ready";
    const { accountId, bindingId } = holder.account;
    if (
      yield* runnerAccountUnsupportedSteps(
        q,
        holder.runnerId,
        bindingId,
        holder.agent as RunnerCodingAgent,
      )
    )
      return "unavailable";
    const readiness = yield* bindingReadinessSteps(q, {
      bindingId,
      model: holder.model,
      now: at,
      purpose: "helper",
      runnerCapacity: false,
      refreshable: options.refreshableSteps ? yield* options.refreshableSteps(q, accountId) : true,
    });
    return readiness.ready ? "ready" : readiness.reason === "busy" ? "busy" : "unavailable";
  }

  function* startSteps(q: Q, itemId: string, sessionId: string, prompt: string): Steps<boolean> {
    const holder = yield* options.holder(q, itemId);
    if (!holder || (yield* readinessSteps(q, itemId, holder, now())) !== "ready") return false;
    try {
      yield* q.transaction((savepoint) =>
        options.helpers.dispatchSteps(savepoint, {
          runnerId: holder.runnerId,
          sessionId,
          purpose: "conversation",
          profile: { agent: holder.agent as RunnerProfile["agent"], model: holder.model },
          prompt,
          ...(holder.account ? { account: holder.account } : {}),
          conversation: { itemId, runId: holder.runId, resumeSessionId: holder.sessionId },
        }),
      );
      return true;
    } catch (error) {
      journalCaught(error, "runner-backend.conversation.start", itemId);
      return false;
    }
  }
  return {
    lane(itemId: string): Promise<"closed" | "full" | "free"> {
      return store.run(function* (q) {
        const holder = yield* options.holder(q, itemId);
        const at = now();
        if (!holder) {
          unavailable.delete(itemId);
          return "closed";
        }
        const readiness = yield* readinessSteps(q, itemId, holder, at);
        if (readiness !== "unavailable") {
          unavailable.delete(itemId);
          return readiness === "busy"
            ? "full"
            : yield* runnerConversationLaneSteps(q, holder.runnerId, at);
        }
        const { runnerId, runId, sessionId, bindingId } = holder;
        const key = JSON.stringify([runnerId, runId, sessionId, bindingId]);
        const waiting = unavailable.get(itemId);
        const since = waiting?.holder === key ? waiting.since : at;
        unavailable.set(itemId, { holder: key, since });
        return at - since < SESSION_GRACE_MS ? "full" : "closed";
      });
    },
    startSteps,
    async open(itemId: string): Promise<ConversationTurn[]> {
      const rows = await store.run((q) => unfinishedConversationHelpersSteps(q));
      return rows.flatMap((row) => {
        const command = JSON.parse(
          Buffer.from(
            (JSON.parse(row.envelope) as { payload: string }).payload,
            "base64url",
          ).toString("utf8"),
        ) as { conversation?: { itemId?: string } };
        if (command.conversation?.itemId !== itemId || row.sessionId === null) return [];
        return [
          {
            commandId: row.id,
            sessionId: row.sessionId,
            result:
              row.result === null ? null : RunnerHelperResultSchema.parse(JSON.parse(row.result)),
            expired: row.expiresAt <= now(),
          },
        ];
      });
    },
    finishSteps(q: Q, commandId: string): Steps<void> {
      return options.helpers.finishSteps(q, commandId);
    },
  };
}

export type ConversationTurns = ReturnType<typeof conversationTurns>;
