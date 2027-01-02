import { isAt } from "../core";
import {
  emitJobReady,
  endWorkIssueSteps,
  FORM_KEY,
  getWorkItemSteps,
  holdWorkIssueSteps,
  lockWorkItemStateSteps,
  saveWorkIssueSteps,
  workStartSteps,
  type Db,
  type Job,
  type Q,
  type Steps,
  type WorkIssueRow,
  type WorkItemRecord,
  type WorkStartRecord,
} from "../db";
import { journalCaught } from "../journal";
import type { IssueProvider } from "../plugins";
import {
  actorRefusalSteps,
  linkNewIssueSteps,
  retryRacedWrite,
  startWorkSteps,
  type FreshIssue,
} from "../work-start";
import { choiceSteps, type RunningTrackers } from "./choice";
import type { NewIssuePlaces } from "./places";
import { issueWords, sendNewIssue } from "./send";

const MINUTE = 60_000;
/* Invariant: Longer than the places, the three calls and the wait of one request together. */
const LOCK_MS = 5 * MINUTE;
const AGAIN = [1, 5, 15, 60].map((minutes) => minutes * MINUTE);

/* Why: A tracker whose issues live with the code makes one for work in a repository too. */
export function newIssuesReader(running: RunningTrackers) {
  return function* (q: Q, workspaceId: string): Steps<boolean> {
    return (yield* choiceSteps(q, workspaceId, running)).connections.size > 0;
  };
}

/* Why: A person wrote this text here. Any other text comes from a plugin, an agent or an app. */
const WRITTEN_HERE = ["proposal:", FORM_KEY, "schedule:"];

/* Security: Text that no person here wrote must not call anybody in the tracker. That holds in code too, because each tracker has its own rules for where code ends. */
function quiet(text: string): string {
  return text
    .replace(/(^|[^a-z0-9])@(?=\w)/gi, "$1@\u2060")
    .replace(/https?:\/\/[^\s)\]>]+\/profiles\/[^\s)\]>]+/g, "`$&`");
}

function cameFrom(key: string): string {
  const [kind, source = ""] = key.split(":");
  if (kind === "signal") return `A report of the plugin ${source} in Paws asked for this work.`;
  if (kind === "schedule") return "A schedule in Paws asked for this work.";
  return "This work began in Paws.";
}

function wordsOf(item: WorkItemRecord, start: WorkStartRecord) {
  const key = start.idempotencyKey;
  const clean = WRITTEN_HERE.some((kind) => key.startsWith(kind)) ? String : quiet;
  const { description = "", acceptanceCriteria = null } = item.brief?.issue ?? {};
  const from = `\n\n${clean(cameFrom(key))}`;
  const text = [
    clean(description ?? ""),
    ...(acceptanceCriteria ? [`## Acceptance criteria\n\n${clean(acceptanceCriteria)}`] : []),
  ].join("\n\n");
  return issueWords(clean((item.title ?? item.key).replace(/\s+/g, " ").trim()), text, from);
}

/* Why: What the tracker says of an issue, such as its team and its labels. */
export type NewIssueReader = (issue: {
  instance: string;
  issue: { provider: string; externalId: string; key: string; url?: string };
}) => Promise<FreshIssue>;

type Held = { row: WorkIssueRow; item: WorkItemRecord; start: WorkStartRecord };

export function workIssueJobHandler(options: {
  store: Db;
  places: Pick<NewIssuePlaces, "find">;
  provider: (instance: string) => IssueProvider | undefined;
  read: NewIssueReader;
  workUrl: (itemId: string) => string | null;
  now?: () => number;
  wait?: (ms: number) => Promise<unknown>;
}): (job: Pick<Job, "payload">) => Promise<void> {
  const { store } = options;
  const now = options.now ?? Date.now;

  /* Invariant: Takes the request for this try. Null when the work needs none any more, or not yet. */
  const hold = (itemId: string) =>
    store.transaction(function* (q): Steps<Held | null> {
      const at = now();
      yield* lockWorkItemStateSteps(q, itemId);
      const item = yield* getWorkItemSteps(q, itemId, true);
      const start = yield* workStartSteps(q, itemId);
      if (!item || !start) return null;
      if (!isAt(item, "start") || item.issue) return null;
      const row = yield* holdWorkIssueSteps(q, itemId, at, at + LOCK_MS);
      if (!row) return null;
      const actor = { workspaceId: row.workspaceId, userId: row.startedBy };
      const refusal = yield* actorRefusalSteps(q, actor);
      const reason =
        refusal?.message ??
        (row.version === start.version
          ? null
          : "The work changed after it was started. Start it again.");
      if (reason === null) return { row, item, start };
      yield* saveWorkIssueSteps(q, row, over(row, reason), at);
      return null;
    });

  /* Why: Somebody has to do something first. A made issue stays known. */
  const over = (row: WorkIssueRow, reason: string): Partial<WorkIssueRow> => ({
    ...(row.state === "created" ? {} : { state: "refused" }),
    ...{ reason, nextAt: null, lockedUntil: null },
  });
  const later = (row: WorkIssueRow, reason: string): Partial<WorkIssueRow> => ({
    ...{ reason, tries: row.tries + 1, lockedUntil: null },
    nextAt: now() + AGAIN[Math.min(row.tries, AGAIN.length - 1)]!,
  });
  /* Why: The issue is gone, or its connection is and nobody can look there any more. A person names it, or has a new one made. */
  const lost: Partial<WorkIssueRow> = {
    ...{ state: "uncertain", reason: null, nextAt: null, lockedUntil: null },
    ...{ issueExternalId: null, issueKey: null, issueUrl: null, textHash: null },
  };
  const unconnected = (row: WorkIssueRow, reason: string) =>
    row.sentAt !== null && row.tries >= AGAIN.length - 1 ? lost : later(row, reason);
  const save = (row: WorkIssueRow, change: Partial<WorkIssueRow>) =>
    store.run((q) => saveWorkIssueSteps(q, row, change, now()));

  /* Invariant: The place of a try that may have made the issue stays, so the next one looks for it there. */
  async function placeFor({ row, start }: Held): Promise<Partial<WorkIssueRow> | WorkIssueRow> {
    if (row.sentAt !== null) return row;
    const found = await options.places.find(row.workspaceId, start.repository);
    if (found.kind !== "place") return found.kind === "none" ? {} : over(row, found.reason);
    const { source, label, instance, place } = found;
    return { ...row, provider: source, label, instance, place: place.id, sentAt: now() };
  }

  /* Invariant: Gives the row with its issue, or null when this try is over. */
  async function make(held: Held): Promise<WorkIssueRow | null> {
    const { row } = held;
    let placed: Awaited<ReturnType<typeof placeFor>>;
    try {
      placed = await placeFor(held);
    } catch (error) {
      journalCaught(error, "workIssue.place", row.itemId);
      await save(row, later(row, "The tracker doesn't answer right now."));
      return null;
    }
    if (!("itemId" in placed)) {
      if (placed.reason) await save(row, placed);
      else await begin(held, null);
      return null;
    }
    const target = placed as WorkIssueRow;
    const { provider: source, label, instance, place, sentAt } = target;
    const provider = options.provider(instance!);
    if (!provider?.create) {
      const reason = `The connection to ${label ?? source} doesn't work right now.`;
      await save(row, unconnected(row, reason));
      return null;
    }
    const going = { provider: source, label, instance, place, sentAt };
    if (!(await save(row, going))) return null;
    const answer = await sendNewIssue(
      provider,
      {
        id: row.requestId,
        ...wordsOf(held.item, held.start),
        workUrl: options.workUrl(row.itemId),
        place: place!,
      },
      row.sentAt,
      options,
    );
    if (answer.kind === "created") {
      const made = {
        ...{ state: "created" as const, reason: null, tries: 0 },
        ...{ issueExternalId: answer.externalId, issueKey: answer.key, issueUrl: answer.url },
      };
      return (await save(row, made)) ? { ...target, ...made } : null;
    }
    if (answer.kind === "uncertain") await save(row, lost);
    else
      await save(row, {
        ...later(row, answer.reason),
        // Invariant: The tracker has made nothing, so an admin may still choose another place.
        ...(answer.sure ? { sentAt: null } : {}),
      });
    return null;
  }

  /* Invariant: Links the issue and starts the work in one step, for the person who started it. */
  async function begin(
    { row }: Held,
    content: Extract<FreshIssue, { kind: "ready" }>["content"] | null,
  ) {
    const { itemId, workspaceId, startedBy: userId, version } = row;
    await retryRacedWrite(store, function* (q) {
      const at = now();
      yield* lockWorkItemStateSteps(q, itemId);
      if (!(yield* saveWorkIssueSteps(q, row, {}, at))) return;
      const item = (yield* getWorkItemSteps(q, itemId))!;
      const problem =
        content &&
        (yield* linkNewIssueSteps(q, { itemId, workspaceId, brief: item.brief }, content));
      if (problem) return void (yield* saveWorkIssueSteps(q, row, over(row, problem), at));
      const started = yield* startWorkSteps(q, {
        ...{ actor: { workspaceId, userId }, itemId, expectedVersion: version, now: at },
        ...(content ? {} : { withoutIssue: true as const }),
      });
      if (!started.ok) yield* saveWorkIssueSteps(q, row, over(row, started.refusal.message), at);
      else if (content)
        yield* saveWorkIssueSteps(q, row, { reason: null, nextAt: null, lockedUntil: null }, at);
      else yield* endWorkIssueSteps(q, itemId);
    });
    emitJobReady(store);
  }

  async function link(held: Held, row: WorkIssueRow) {
    const { provider, instance, issueExternalId, issueKey, issueUrl } = row;
    const issue = {
      ...{ provider: provider!, externalId: issueExternalId!, key: issueKey! },
      ...(issueUrl ? { url: issueUrl } : {}),
    };
    const unread = `Paws made the issue ${issueKey} and can't read it right now.`;
    const read = await options.read({ instance: instance!, issue }).catch((error: unknown) => {
      journalCaught(error, "workIssue.read", row.itemId);
      return null;
    });
    if (read?.kind === "ready") return begin({ ...held, row }, read.content);
    if (read?.kind === "not_accepted") await save(row, lost);
    else if (read?.kind === "not_connected") await save(row, unconnected(row, unread));
    else await save(row, later(row, read?.kind === "refused" ? read.reason : unread));
  }

  return async (job) => {
    const itemId = (job.payload as { itemId?: unknown } | null)?.itemId;
    if (typeof itemId !== "string") return;
    const held = await hold(itemId);
    if (!held) return;
    const row = held.row.state === "created" ? held.row : await make(held);
    if (row) await link(held, row);
    emitJobReady(store);
  };
}
