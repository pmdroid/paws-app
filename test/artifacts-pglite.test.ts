import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  artifactPublicationReadySteps,
  getArtifactSteps,
  listArtifactsSteps,
  type Db,
  type Q,
} from "../src/db";
import { describePglite, insertWorkItem, seed, type PgliteTestDb } from "./pglite-fixtures";

const opened: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close();
});

async function connect(open: () => Promise<PgliteTestDb>): Promise<Db> {
  const handle = await open();
  opened.push(handle);
  await insertWorkItem(handle.db, "a");
  return handle.db;
}

function artifact(id: string, sha256: string) {
  return {
    id,
    itemId: "a",
    runId: "r",
    path: "out/shot.png",
    displayName: "shot.png",
    mimeType: "image/png",
    sizeBytes: 3,
    sha256,
    state: "pending" as const,
    assetUrl: null,
    objectKey: null,
    pullRequest: false,
  };
}

function save(
  db: Db,
  row: ReturnType<typeof artifact>,
  extra: { identityHash?: string; requestVersion?: number } = {},
) {
  return seed(db, (q) =>
    q.orm.insert(q.t.linearArtifact).values({ ...row, ...extra, createdAt: 1 }),
  );
}

function mark(db: Db, id: string, assetUrl: string | null) {
  return seed(db, (q: Q) =>
    q.orm
      .update(q.t.linearArtifact)
      .set({ state: assetUrl === null ? "failed" : "uploaded", assetUrl })
      .where(eq(q.t.linearArtifact.id, id)),
  );
}

describePglite((open) => {
  test("a saved artifact is read by its id and listed for its item", async () => {
    const db = await connect(open);
    const first = artifact("x1", "s1");
    await save(db, first);
    await mark(db, "x1", "https://asset");
    const uploaded = { ...first, state: "uploaded" as const, assetUrl: "https://asset" };
    expect(await db.run((q) => getArtifactSteps(q, "x1"))).toEqual(uploaded);
    expect(await db.run((q) => getArtifactSteps(q, "x2"))).toBeNull();
    await mark(db, "x1", null);
    expect(await db.run((q) => listArtifactsSteps(q, "a"))).toEqual([
      { ...first, state: "failed" },
    ]);
    expect(await db.run((q) => listArtifactsSteps(q, "b"))).toEqual([]);
  });

  test("publication waits for attempts and the newest request of each artifact", async () => {
    const db = await connect(open);
    const ready = () => db.run((q) => artifactPublicationReadySteps(q, "a"));
    expect(await ready()).toBe(true);
    await seed(db, (q) =>
      q.orm
        .insert(q.t.linearArtifactAttempt)
        .values({ itemId: "a", identityHash: "h", version: 2, completedVersion: 1 }),
    );
    expect(await ready()).toBe(false);
    await seed(db, (q) => q.orm.update(q.t.linearArtifactAttempt).set({ completedVersion: 2 }));
    expect(await ready()).toBe(true);

    await save(db, artifact("x1", "s1"), { identityHash: "h", requestVersion: 1 });
    expect(await ready()).toBe(false);
    await save(db, artifact("x2", "s2"), { identityHash: "h", requestVersion: 2 });
    expect(await ready()).toBe(false);
    await mark(db, "x2", "https://asset");
    expect(await ready()).toBe(true);
  });

  test("an uploaded replacement resolves an artifact without an identity by its exact path", async () => {
    const db = await connect(open);
    const ready = () => db.run((q) => artifactPublicationReadySteps(q, "a"));
    await save(db, artifact("legacy", "s1"), { requestVersion: 1 });
    await mark(db, "legacy", null);
    expect(await ready()).toBe(false);
    await save(
      db,
      { ...artifact("other", "s2"), path: "out/other.png" },
      { identityHash: "o", requestVersion: 2 },
    );
    await mark(db, "other", "https://other");
    expect(await ready()).toBe(false);
    await save(db, artifact("x2", "s3"), { identityHash: "h", requestVersion: 3 });
    await mark(db, "x2", "https://asset");
    expect(await ready()).toBe(true);
  });
});
