import { wakeFlowSteps } from "./issue-flows";
import { and, desc, eq, ilike, inArray, sql } from "drizzle-orm";
import { hostAddress, readHostAddress } from "../core";
import { type Q, type Steps, type Db } from "./db";
import type { WorkItemRecord } from "./items";
import { pullExecutionSteps } from "./delivery-executions";
import { enqueueIssuePullUpdateSteps } from "./issue-source-updates";
import { enqueueOutboxOnceSteps } from "./outbox";
import { enqueueWorkspaceWebhookSteps } from "./workspace-webhooks";
import type { itemBranchState, itemPullRequest } from "./schema-pg";

export type ItemBranchState = typeof itemBranchState.$inferSelect;

export type ItemPullRequest = Omit<
  typeof itemPullRequest.$inferSelect,
  "publishedHead" | "openFindingsLine" | "draft" | "readyMarkedAt"
>;

type RecordedPullRequest = ItemPullRequest & {
  draft?: number;
  published?: { head: string; line: string };
};

export function* recordItemBranchStateSteps(q: Q, state: ItemBranchState): Steps<void> {
  const { itemBranchState } = q.t;
  const { runId, head, base, commits, recordedAt } = state;
  yield* q.exec(
    q.orm.insert(itemBranchState).values(state).onConflictDoUpdate({
      target: itemBranchState.itemId,
      set: { runId, head, base, commits, recordedAt },
    }),
  );
}

export async function recordItemBranchState(store: Db, state: ItemBranchState): Promise<void> {
  await store.run((q) => recordItemBranchStateSteps(q, state));
}

export function* getItemBranchStateSteps(q: Q, itemId: string): Steps<ItemBranchState | null> {
  const { itemBranchState } = q.t;
  const row = yield* q.one(
    q.orm.select().from(itemBranchState).where(eq(itemBranchState.itemId, itemId)),
  );
  return row ?? null;
}

export function* recordItemPullRequestSteps(q: Q, pull: RecordedPullRequest): Steps<void> {
  const { itemPullRequest, workItemRepository } = q.t;
  const { published, ...row } = pull;
  const before = yield* q.one(
    q.orm
      .select({ pullNumber: itemPullRequest.pullNumber })
      .from(itemPullRequest)
      .where(eq(itemPullRequest.itemId, pull.itemId)),
  );
  const findings = published
    ? { publishedHead: published.head, openFindingsLine: published.line }
    : {};
  yield* q.exec(
    q.orm
      .insert(itemPullRequest)
      .values({ ...row, ...findings })
      .onConflictDoUpdate({
        target: itemPullRequest.itemId,
        set: {
          ...(before?.pullNumber !== pull.pullNumber
            ? { readyMarkedAt: null, draft: pull.draft ?? 0 }
            : {}),
          pullNumber: pull.pullNumber,
          pullUrl: sql`COALESCE(excluded.pull_url, ${itemPullRequest.pullUrl})`,
          ...findings,
        },
      }),
  );
  /* Why: The same commit can be published more than once, and each time may be the one that a workflow waits for. */
  const call = published ? yield* pullExecutionSteps(q, pull.itemId) : null;
  if (published && !call?.input.early)
    yield* wakeFlowSteps(q, pull.itemId, `pull:${published.head}:${call?.id ?? ""}`, pull.openedAt);
  /* Invariant: Republishing records the same number again; only the first record of a number is
   * an event.
   */
  if (before?.pullNumber === pull.pullNumber) return;
  const repository = pull.pullUrl
    ? null
    : yield* q.one(
        q.orm
          .select({ owner: workItemRepository.owner, repo: workItemRepository.repo })
          .from(workItemRepository)
          .where(eq(workItemRepository.itemId, pull.itemId)),
      );
  const url =
    pull.pullUrl ??
    (repository
      ? hostAddress("change", {
          repository: `${repository.owner}/${repository.repo}`,
          number: pull.pullNumber,
        })
      : null);
  if (url === null) return;
  yield* enqueueIssuePullUpdateSteps(q, {
    itemId: pull.itemId,
    repository: readHostAddress("change", url)?.repository ?? "",
    number: pull.pullNumber,
    url,
    state: "open",
    now: pull.openedAt,
  });
  yield* enqueueWorkspaceWebhookSteps(q, {
    type: "pull_request.opened",
    itemId: pull.itemId,
    pullNumber: pull.pullNumber,
    url,
    now: pull.openedAt,
  });
}

export async function recordItemPullRequest(store: Db, pull: RecordedPullRequest): Promise<void> {
  await store.transaction((q) => recordItemPullRequestSteps(q, pull));
}

export function* getItemPullRequestSteps(q: Q, itemId: string): Steps<ItemPullRequest | null> {
  const { itemPullRequest } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        itemId: itemPullRequest.itemId,
        pullNumber: itemPullRequest.pullNumber,
        pullUrl: itemPullRequest.pullUrl,
        openedAt: itemPullRequest.openedAt,
      })
      .from(itemPullRequest)
      .where(eq(itemPullRequest.itemId, itemId)),
  );
  return row ?? null;
}

export function* listItemPullRequestsSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<ItemPullRequest[]> {
  if (itemIds.length === 0) return [];
  const { itemPullRequest } = q.t;
  return yield* q.all(
    q.orm
      .select({
        itemId: itemPullRequest.itemId,
        pullNumber: itemPullRequest.pullNumber,
        pullUrl: itemPullRequest.pullUrl,
        openedAt: itemPullRequest.openedAt,
      })
      .from(itemPullRequest)
      .where(inArray(itemPullRequest.itemId, [...itemIds])),
  );
}

/* Why: Every item that opened or merged one of these pull requests, finished ones too, in any workspace. Paws can close out a pull request that it didn't record as the item's own. */
export function* listPullRequestItemsSteps(
  q: Q,
  { owner, repo }: { owner: string; repo: string },
  pullNumbers: readonly number[],
) {
  if (pullNumbers.length === 0) return [];
  const { itemPullRequest, remoteMergeFact, workItemRepository } = q.t;
  const numbers = [...pullNumbers];
  return yield* q.all(
    q.orm
      .select({ itemId: itemPullRequest.itemId, pullNumber: itemPullRequest.pullNumber })
      .from(itemPullRequest)
      .innerJoin(workItemRepository, eq(workItemRepository.itemId, itemPullRequest.itemId))
      .where(
        and(
          sql`lower(${workItemRepository.owner}) = lower(${owner})`,
          sql`lower(${workItemRepository.repo}) = lower(${repo})`,
          inArray(itemPullRequest.pullNumber, numbers),
        ),
      )
      .union(
        q.orm
          .select({ itemId: remoteMergeFact.itemId, pullNumber: remoteMergeFact.pullNumber })
          .from(remoteMergeFact)
          .where(
            and(
              sql`lower(${remoteMergeFact.repositoryOwner}) = lower(${owner})`,
              sql`lower(${remoteMergeFact.repositoryName}) = lower(${repo})`,
              inArray(remoteMergeFact.pullNumber, numbers),
            ),
          ),
      ),
  );
}

export async function getItemPullRequest(
  store: Db,
  itemId: string,
): Promise<ItemPullRequest | null> {
  return store.run((q) => getItemPullRequestSteps(q, itemId));
}

export function* getPublishedHeadSteps(q: Q, itemId: string): Steps<string | null> {
  const { itemPullRequest } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ head: itemPullRequest.publishedHead })
      .from(itemPullRequest)
      .where(eq(itemPullRequest.itemId, itemId)),
  );
  return row?.head ?? null;
}

export function* getOpenFindingsLineSteps(q: Q, itemId: string): Steps<string | null> {
  const { itemPullRequest } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ line: itemPullRequest.openFindingsLine })
      .from(itemPullRequest)
      .where(eq(itemPullRequest.itemId, itemId)),
  );
  return row?.line ? row.line : null;
}

export function* withOpenFindingsSteps(q: Q, itemId: string, body: string): Steps<string> {
  const line = yield* getOpenFindingsLineSteps(q, itemId);
  return line === null ? body : `${body}\n\n${line}`;
}

type StopOptions = { reason?: boolean; pullClosing?: boolean };

export function* stoppedResponseSteps(
  q: Q,
  item: WorkItemRecord,
  lead: string,
  options: StopOptions = {},
): Steps<string> {
  const state = yield* getItemBranchStateSteps(q, item.id);
  const pull = yield* getItemPullRequestSteps(q, item.id);
  const wip = item.checkpoint?.wipCommit;
  const kept = wip !== undefined && wip !== item.checkpoint?.baseSha;
  if (options.reason && pull === null && !state?.commits && !(state === null && kept)) return lead;
  const branch =
    state !== null
      ? `has ${state.commits === 0 ? "no" : state.commits} commit${state.commits === 1 ? "" : "s"}`
      : kept
        ? "is kept"
        : "has no commits";
  const pr =
    pull === null
      ? "no PR was opened"
      : options.pullClosing
        ? `PR #${pull.pullNumber} will be closed`
        : `PR #${pull.pullNumber} stays open`;
  return `${lead} Branch ${item.branchName} ${branch}; ${pr}.`;
}

type EndedSession = {
  sessionId: string;
  generation: number;
  item: WorkItemRecord;
  outcome: "stopped" | "manual";
  now: number;
};

function payloadField(q: Q, key: "plan" | "identifier") {
  const { payload } = q.t.outbox;
  const field = sql.raw(`'${key}'`);
  return { text: sql`(${payload}->>${field})`, type: sql`jsonb_typeof(${payload}->${field})` };
}

export function* enqueueEndedSessionFaceSteps(q: Q, input: EndedSession): Steps<void> {
  const { outbox } = q.t;
  const identifier = input.item.key;
  const plan = payloadField(q, "plan");
  const previous = yield* q.one(
    q.orm
      .select({ plan: sql<string>`${plan.text}` })
      .from(outbox)
      .where(
        and(
          eq(outbox.target, "linear"),
          eq(outbox.orderingKey, input.sessionId),
          ilike(outbox.op, "linear.session.%"),
          sql`${plan.type} = 'array'`,
          sql`COALESCE(${payloadField(q, "identifier").text}, ${identifier}) = ${identifier}`,
        ),
      )
      .orderBy(desc(outbox.id))
      .limit(1),
  );
  const steps = previous
    ? (JSON.parse(previous.plan) as { content: string; status: string }[])
    : [];
  const planned = steps.map((step) => ({
    content: step.content,
    status: step.status === "completed" ? "completed" : "canceled",
  }));
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "linear.session.plan",
    orderingKey: input.sessionId,
    delivery: "stop",
    generation: input.generation,
    idempotencyKey: `session-end:${input.outcome}:${input.sessionId}:${input.generation}`,
    payload: {
      sessionId: input.sessionId,
      ...(planned.length ? { plan: planned } : {}),
      summary: `${input.item.key}: ${input.outcome}`,
      identifier: input.item.key,
      itemId: input.item.id,
    },
    now: input.now,
  });
}
