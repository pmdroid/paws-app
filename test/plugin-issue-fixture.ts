import { expect } from "bun:test";
import { eq } from "drizzle-orm";
import { bindWorkItemRepository, type Db } from "../src/db";
import { createPluginIssues, type Owner } from "../src/extensions";
import type { IssueProvider, NewIssue } from "../src/plugins";
import { sendNewIssue } from "../src/tracker-issues";
import { insertWorkItemSteps, insertWorkStartSteps } from "./pglite-fixtures";

export const OWNER: Owner = { workspaceId: "w", package: "@acme/paws-notes", plugin: "notes" };
export const PLACE = { repository: "acme/app" };
export const ISSUE = { key: "a", itemId: "work", title: "Fix the shelf", body: "It is crooked." };

/* Why: Two workspaces, and work of the first one that came from an issue of its tracker. */
export async function seedWork(db: Db, instance = "fake", externalId = "src-work") {
  await db.transaction(function* (q) {
    for (const id of ["w", "other"]) {
      yield* q.exec(q.orm.insert(q.t.workspace).values({ id, name: id, createdAt: 1 }));
      const person = { id: `user-${id}`, linearUserId: id, name: id, email: `${id}@acme.test` };
      yield* q.exec(q.orm.insert(q.t.workspaceUser).values(person));
    }
  });
  await addWork(db, "work", { instance, externalId });
}

export async function addWork(
  db: Db,
  id: string,
  change: { workspaceId?: string; repo?: string; instance?: string; externalId?: string | null },
) {
  const { workspaceId = "w", repo = "app", instance = "fake", externalId = `src-${id}` } = change;
  await db.transaction(function* (q) {
    yield* insertWorkItemSteps(q, id);
    yield* insertWorkStartSteps(q, id, { workspaceId, userId: `user-${workspaceId}` });
    const known = externalId !== null;
    yield* q.exec(
      q.orm
        .update(q.t.workItem)
        .set({
          issueProvider: known ? instance : null,
          issueInstance: known ? instance : null,
          issueExternalId: externalId,
          issueKey: known ? "SRC-1" : null,
        })
        .where(eq(q.t.workItem.id, id)),
    );
  });
  const remoteUrl = `https://github.com/acme/${repo}.git`;
  await bindWorkItemRepository(db, id, { owner: "acme", repo, remoteUrl });
}

/* Why: Time passes only when Paws waits, so a test needs no real 30 seconds. */
export function issueClock(at: number) {
  const clock = {
    at,
    waits: [] as number[],
    onWait: () => {},
    now: () => clock.at,
    async wait(ms: number) {
      clock.waits.push(ms);
      clock.at += ms;
      clock.onWait();
    },
  };
  return clock;
}

/* Why: The first answer gets lost, then the same request comes again, as after a restart. `count` is how many issues the tracker made. */
export async function sendTwice(
  provider: IssueProvider,
  place: string,
  clock: ReturnType<typeof issueClock>,
  answers: { lose(): void; keep(): void; count(): number },
) {
  const request = {
    ...{ id: crypto.randomUUID(), place, title: "Fix the shelf", body: "It is crooked." },
    workUrl: "https://paws.example.test/issues/work",
  };
  const before = answers.count();
  const began = clock.at;
  answers.lose();
  const made = await sendNewIssue(provider, request, null, clock);
  expect(made).toMatchObject({ kind: "created" });
  answers.keep();
  expect(await sendNewIssue(provider, request, began, clock)).toEqual(made);
  expect(answers.count() - before).toBe(1);
  expect(clock.waits).toEqual([]);
  return made;
}

const signal = new AbortController().signal;
/* Why: Each one is another Paws process, so nothing is shared but the database. */
export function issueAsker(
  store: Db,
  clock: ReturnType<typeof issueClock>,
  provider: () => IssueProvider | undefined,
) {
  const create = createPluginIssues({
    store,
    provider,
    workUrl: (itemId) => `https://paws.example.test/issues/${itemId}`,
    now: clock.now,
    wait: clock.wait,
  });
  const ask = (
    change: Partial<NewIssue> = {},
    owner = OWNER,
    place: { repository: string | null } = PLACE,
  ) => create(owner, place, { ...ISSUE, ...change }, signal);
  return Object.assign(ask, { create });
}
