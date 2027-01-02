import { eq } from "drizzle-orm";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  sessionProgressRowSteps,
  type Db,
  type OutsideStatuses,
} from "../src/db";
import { createOutsideStatuses, createStatusLook } from "../src/outside-status";
import {
  createFakeIssueProvider,
  fakeIssueProviderDefinition,
  type SessionMirrorEvent,
  type SessionMirrorStatus,
} from "../src/plugins";
import { ownWords } from "../src/workflows";
import { seed } from "./pglite-fixtures";
import { wireSources } from "./wire-sources";

const START = 1_700_000_000_000;
type StatusEvent = Extract<SessionMirrorEvent, { kind: "status" }>;

export const SAYS: SessionMirrorStatus = {
  ...{ means: "working", code: "running", line: "1 of 9 tests passed", outcome: null },
  ...{ step: "implement", who: null, until: null },
  steps: [{ id: "implement", title: "Build it", means: "working" }],
};

/* Why: What a place outside is told of this work when no admin shares more. */
export async function toldOutside(db: Db, itemId: string, now: number) {
  const statuses = createOutsideStatuses({ words: ownWords, codeHost: "GitHub" });
  const asks = new Map([[itemId, { shares: { workflowWords: false } }]]);
  return (await db.run((q) => statuses(q, asks, now))).get(itemId)!;
}

/* Why: The list that the agent made for itself, as saved. */
export async function agentList(db: Db, item: { sessionId: string | null; key: string }) {
  const owner = { sessionId: item.sessionId!, identifier: item.key };
  const saved = await db.run((q) => sessionProgressRowSteps(q, owner));
  return saved?.agentSteps ?? [];
}

/* Why: Paws with one source whose sessions show in another system. The test says what the status of each work is. */
export async function statusWorld(db: Db) {
  const at = { now: START };
  const now = () => at.now;
  const says = new Map<string, SessionMirrorStatus>();
  const provider = createFakeIssueProvider({ instance: "fake", now });
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({ id: "ws", name: "Kyku", createdAt: START }),
  );
  const statuses: OutsideStatuses<SessionMirrorStatus> = function* (_q, asks) {
    yield* [];
    return new Map([...asks.keys()].flatMap((id) => (says.has(id) ? [[id, says.get(id)!]] : [])));
  };
  async function server(reads: OutsideStatuses<SessionMirrorStatus> = statuses, store = db) {
    const { sessionMirror: mirror } = await wireSources(store, {
      issueProviders: [
        {
          ...{ instance: "fake", definition: fakeIssueProviderDefinition },
          ...{ provider, sessionMirror: provider.sessionMirror },
        },
      ],
      ...{ now, statuses: reads },
    });
    await mirror.sync();
    const look = createStatusLook({ db: store, places: mirror.statusPlaces, statuses: reads, now });
    return { mirror, look };
  }
  const paws = await server();
  const events = () =>
    db.run((q) => {
      const { sessionMirrorEvent: event } = q.t;
      return q.all(q.orm.select().from(event).orderBy(event.id));
    });
  const sent = () =>
    provider.sessionMirror.deliveries.filter(
      (event): event is StatusEvent => event.kind === "status",
    );
  const tell = async () => {
    await paws.look.due();
    await paws.mirror.deliver();
  };
  return {
    ...{ db, at, now, says, provider, server, sent, tell, ...paws },
    lines: () => sent().map(({ status }) => status.line),
    kinds: () => provider.sessionMirror.deliveries.map(({ kind }) => kind),
    async work(id: string) {
      await insertQueuedItem(db, { id, title: "Sort widgets" });
      await seed(db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({
            ...{ linearIssueId: null, linearIdentifier: null, sessionKey: null },
            issueProvider: fakeIssueProviderDefinition.name,
            ...{ issueExternalId: `issue-${id}`, issueKey: `FAKE-${id}` },
          })
          .where(eq(q.t.workItem.id, id)),
      );
      await beginImplementRun(db, id, at.now);
      says.set(id, SAYS);
      await tell();
      return (await getWorkItem(db, id))!;
    },
    async mark(id: string) {
      const row = (await db.run((q) => q.all(q.orm.select().from(q.t.statusChange)))).find(
        ({ itemId }) => itemId === id,
      );
      return row?.changed ?? 0;
    },
    remembered: () => db.run((q) => q.all(q.orm.select().from(q.t.statusSent))),
    events,
    waiting: async () =>
      (await events()).filter(({ kind, deliveredAt }) => kind === "status" && deliveredAt === null),
    change: (id: string) => applyWorkItemEvent(db, id, "blocking_question"),
  };
}
export type StatusWorld = Awaited<ReturnType<typeof statusWorld>>;
