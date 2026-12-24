import { createHash } from "node:crypto";
import {
  issueStateUpdates,
  linearWatchDueItemsSteps,
  linearWatchItemKey,
  linearWatchItemSteps,
  pruneLinearWatchSteps,
  recordLinearWatchSteps,
  sessionMirrorTransitions,
  type Db,
  type LinearWatchItem,
} from "../db";
import { journalCaught } from "../journal";
import type { SessionMirrorEvent } from "../plugins";
import { createLinearIssueProvider } from "./issue-provider";
import { isRecord } from "./read";
import { createLinearSessionMirror, createMemoryLinearMirrorState } from "./session-mirror";

/** One thing a path sends to Linear for an item. Text and addresses are kept as hashes only. */
export type LinearSend = {
  kind: "status" | "session_link" | "pull_link" | "message";
  /** The state type, the hash of the address, or the kind and id of the message. */
  id: string;
  text?: string;
  at: number;
};

const DAY = 24 * 60 * 60_000;
const MAX_STEPS = 1_000;
const MAX_ITEMS = 20;
const SETTLE_MS = 10 * 60_000;
/** Sent posts are pruned after this long, so older work can't be compared in full. */
const SENDS_KEPT_MS = 7 * DAY;
const RECORDS_KEPT_MS = 30 * DAY;

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** Both paths post the same stop and the same answer note under ids of their own. */
function messageId(key: string): string {
  if (key.startsWith("command:stop:") || key.startsWith("ended:")) return "stopped";
  return key.replace(/^question:([^:]+):opened$/, "question:$1");
}

/** What the old path sent, from the rows it queued. `held` names messages it queued and dropped. */
function builtinSends(item: LinearWatchItem): { sends: LinearSend[]; held: Set<string> } {
  const sends: LinearSend[] = [];
  const held = new Set<string>();
  for (const row of item.queued) {
    const payload = isRecord(row.payload) ? row.payload : {};
    const { itemId, body, kind, ephemeral, stateType } = payload;
    if (typeof itemId === "string" && itemId !== item.id) continue;
    const at = row.createdAt;
    const id = messageId(row.idempotencyKey);
    const text = hash(typeof body === "string" ? body : "");
    const message = row.op === "elicitation" || (row.op === "activity" && ephemeral !== true);
    if (row.status !== "sent") {
      if (message) held.add(id);
    } else if (message)
      sends.push({
        kind: "message",
        id: `${row.op === "activity" ? String(kind) : row.op} ${id}`,
        text,
        at,
      });
    else if (row.op === "status") sends.push({ kind: "status", id: String(stateType), at });
    else if (row.op === "linear.session.links" && Array.isArray(payload["addedExternalUrls"]))
      for (const link of payload["addedExternalUrls"])
        if (isRecord(link) && link["label"] === "Pull request")
          sends.push({ kind: "pull_link", id: hash(String(link["url"])), at });
  }
  return { sends, held };
}

/**
 * What the plugin would send for the same item: its session record goes through the plugin's own
 * mirror and provider, whose Linear calls are only recorded.
 */
async function pluginSends(item: LinearWatchItem, held: Set<string>): Promise<LinearSend[]> {
  const sends: LinearSend[] = [];
  let step = { id: "", at: item.createdAt };
  const message = (kind: string, body: string) =>
    sends.push({
      kind: "message",
      id: `${kind} ${messageId(step.id)}`,
      text: hash(body),
      at: step.at,
    });
  const mirror = createLinearSessionMirror({
    instance: "watch",
    state: createMemoryLinearMirrorState(),
    settings: async () => ({ mirror: true, detail: "detailed" }),
    now: () => step.at,
    sessions: {
      createActivity: async (activity) => {
        // The old path acknowledges a delegation outside its queue, so neither side lists it.
        if (!step.id.startsWith("started:")) message(activity.kind, activity.body);
        return { id: step.id };
      },
      createElicitation: async (question) => {
        message("elicitation", question.body);
        return { id: step.id };
      },
      updateSession: async () => ({ id: item.sessionKey }),
      createSessionOnIssue: async () => ({ id: item.sessionKey }),
    },
  });
  const provider = createLinearIssueProvider({
    tracker: {
      loadEpic: unread,
      listDeps: unread,
      setStatus: async ({ stateType }) => {
        sends.push({ kind: "status", id: stateType, at: step.at });
      },
      createIssueAttachment: async ({ url }) => {
        const pull = url === item.pullUrl;
        sends.push({ kind: pull ? "pull_link" : "session_link", id: hash(url), at: step.at });
      },
    },
    webhookSecret: async () => null,
    connection: async () => ({ connected: true }),
    mirror,
  });
  await mirror.startSession({ sessionId: item.sessionKey, issueId: item.issueId });

  const steps: { id: string; at: number; send: () => Promise<void> }[] = [];
  const show = (
    eventId: string,
    at: number,
    event: Pick<SessionMirrorEvent, "kind"> & Record<string, unknown>,
  ) =>
    steps.push({
      id: eventId.replace(/^activity:(outbox|post):/, ""),
      at,
      send: () =>
        mirror.deliver({
          eventId,
          sessionId: item.sessionKey,
          itemId: item.id,
          issue: {
            externalId: item.issueId,
            key: item.issueKey ?? item.issueId,
          },
          sequence: steps.length,
          occurredAtMs: at,
          ...event,
        } as SessionMirrorEvent),
    });
  const move = (change: { from: string; to: string; version: number; at: number }) => {
    for (const { key, update } of issueStateUpdates({ ...change, title: item.title }))
      steps.push({
        id: key,
        at: change.at,
        send: () =>
          update.kind === "session"
            ? provider.postSessionLink(item.issueId, { url: item.id, title: update.title })
            : provider.setStatus(item.issueId, update.status),
      });
  };
  // The old path queues work at once, where a plugin's start is approved first.
  move({ from: "proposed", to: "queued", version: 0, at: item.createdAt });
  for (const change of item.changes) {
    const moved = { ...change, from: change.fromState, to: change.toState };
    move(moved);
    for (const event of sessionMirrorTransitions(moved))
      show(event.eventId, change.at, { ...event.payload, kind: event.kind });
  }
  for (const entry of item.entries) {
    // The old path records its own answer note; the plugin makes one from the answered question.
    if (entry.sourceKey.startsWith("outbox:paws-answer:")) continue;
    show(`activity:${entry.sourceKey}`, entry.createdAt, {
      kind: entry.kind as "thought",
      body: entry.body,
    });
  }
  const answeredInPaws = new Set(item.queued.map((row) => row.idempotencyKey));
  for (const asked of item.questions) {
    if (asked.kind === "github-auth" || asked.status === "queued") continue;
    show(`question:${asked.id}:opened`, asked.createdAt, {
      kind: "question_opened",
      questionId: asked.id,
      body: asked.body,
      options: [],
      answerable: false,
    });
    const note = `paws-answer:${asked.id}`;
    if (asked.answer !== null && answeredInPaws.has(note))
      show(note, asked.answeredAt ?? asked.createdAt, {
        kind: "question_answered",
        questionId: asked.id,
        answer: asked.answer,
      });
  }
  const { pullUrl, pullNumber, pullOpenedAt } = item;
  if (pullUrl !== null && pullNumber !== null)
    steps.push({
      id: "pull",
      at: pullOpenedAt ?? item.createdAt,
      send: () =>
        provider.linkPullRequest(item.issueId, {
          repository: "",
          number: pullNumber,
          url: pullUrl,
          state: "open",
        }),
    });
  steps.sort((a, b) => a.at - b.at);
  for (const next of steps) {
    step = next;
    if (!held.has(messageId(next.id))) await next.send();
  }
  return sends;
}

const NAMES = {
  status: "status",
  session_link: "session link",
  pull_link: "pull request link",
  message: "message",
} as const;

/**
 * Compares what both paths send for one item. Different text is listed and still matches, and so
 * is the session link, which only the plugin adds to the issue.
 */
export function compareLinearSends(builtin: readonly LinearSend[], plugin: readonly LinearSend[]) {
  const failures: string[] = [];
  const notes: string[] = [];
  const of = (sends: readonly LinearSend[], kind: LinearSend["kind"]) =>
    sends.filter((send) => send.kind === kind);
  const statuses = (sends: readonly LinearSend[]) =>
    of(sends, "status")
      .map((send) => send.id)
      .filter((id, index, all) => id !== all[index - 1])
      .join(", ") || "none";
  if (statuses(builtin) !== statuses(plugin))
    failures.push(
      `status: the old path set ${statuses(builtin)}; the plugin path would set ${statuses(plugin)}.`,
    );
  for (const kind of ["session_link", "pull_link", "message"] as const) {
    const old = new Map(of(builtin, kind).map((send) => [send.id, send]));
    const next = new Map(of(plugin, kind).map((send) => [send.id, send]));
    for (const id of old.keys())
      if (!next.has(id))
        failures.push(`${NAMES[kind]}: the old path sent ${id}; the plugin path would not.`);
    for (const [id, send] of next) {
      const same = old.get(id);
      if (same === undefined)
        (kind === "session_link" ? notes : failures).push(
          `${NAMES[kind]}: the plugin path would send ${id}; the old path did not.`,
        );
      else if (same.text !== send.text) notes.push(`text: ${id} reads differently.`);
    }
  }
  // Questions wait in a queue of their own, so their time says nothing about the order.
  const place = new Map(of(builtin, "message").map((send, index) => [send.id, index]));
  const shared = of(plugin, "message").filter(
    ({ id }) => place.has(id) && !id.startsWith("elicitation "),
  );
  const swapped = shared.find((send, index) => {
    const before = shared[index - 1];
    return before && before.at < send.at && place.get(before.id)! > place.get(send.id)!;
  });
  if (swapped) failures.push(`order: ${swapped.id} would come at another place.`);
  return { matches: failures.length === 0, differences: [...failures, ...notes] };
}

/**
 * Compares the sends of work that ended on the old path and stores each result once. It reads only
 * what Paws stored, so a restart loses nothing; work whose posts may be gone is incomplete.
 */
export async function recordEndedLinearSends(
  store: Db,
  { workspaceId, now }: { workspaceId: string; now: number },
): Promise<void> {
  await store.run((q) => pruneLinearWatchSteps(q, now - RECORDS_KEPT_MS));
  const due = await store.run((q) =>
    linearWatchDueItemsSteps(q, {
      workspaceId,
      endedAfter: now - SENDS_KEPT_MS,
      endedBefore: now - SETTLE_MS,
      limit: MAX_ITEMS,
    }),
  );
  for (const itemId of due)
    try {
      const item = await store.run((q) => linearWatchItemSteps(q, itemId, MAX_STEPS + 1));
      if (item === null) continue;
      const steps = [item.changes, item.entries, item.questions, item.queued];
      const reason = steps.some((rows) => rows.length > MAX_STEPS)
        ? `it has more than ${MAX_STEPS} steps`
        : item.createdAt < now - SENDS_KEPT_MS
          ? "its first posts may no longer be stored"
          : null;
      const { sends: builtin, held } = builtinSends(item);
      const plugin = reason === null ? await pluginSends(item, held) : [];
      const result =
        reason === null
          ? compareLinearSends(builtin, plugin)
          : {
              matches: false,
              differences: [`incomplete: ${itemId} wasn't compared, as ${reason}.`],
            };
      await store.run((q) =>
        recordLinearWatchSteps(q, {
          workspaceId,
          dedupeKey: linearWatchItemKey(itemId),
          deliveryId: null,
          receivedAt: now,
          builtin: reason === null ? builtin : [],
          plugin,
          ...result,
        }),
      );
    } catch (caught) {
      journalCaught(caught, "linear.pluginPath.watchSends", itemId);
    }
}

async function unread(): Promise<never> {
  throw new Error("The watched Linear plugin reads nothing from Linear.");
}
