import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import {
  addEvidenceUploadsSteps,
  finishEvidenceUploadSteps,
  getEvidence,
  insertQueuedItem,
  insertRun,
  listEvidenceUploadsSteps,
  recordCopyDeletedSteps,
  recordItemPullRequest,
  saveDeletesUploadedEvidence,
  saveEvidenceObject,
  startEvidenceUploadSteps,
  type EvidenceUploadResult,
  type Q,
  type pgSchema,
} from "../db";
import { createEvidenceStore, handleEvidenceRequest } from "../evidence";
import type { Change, HostAnswer } from "../plugins";
import { createFakeRunFileObjects } from "../run-files";
import { uploadPullRequestEvidenceSteps } from "./evidence-uploads";
import { deleteUploadedCopies } from "./uploaded-copies";
import type { WorkItemState } from "../core";

const HEAD = "a".repeat(40);
const REPOSITORY = "acme/widgets";
const NOW = 1_700_000_000_000;
const LINK = "https://files.example/shot.png";
const CONFIRMED: EvidenceUploadResult = { state: "confirmed", url: LINK, hostId: "host-1" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup({ bucket = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "paws-uploaded-copies-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const { db, close } = await tempStore();
  cleanups.push(close);
  await insertQueuedItem(db, { id: "ENG-7", sessionKey: "ses_1", title: "Screens" });
  const run = await insertRun(db, { itemId: "ENG-7", now: NOW, agent: "claude" });
  await recordItemPullRequest(db, {
    itemId: "ENG-7",
    pullNumber: 1,
    pullUrl: "https://fake.example/1",
    openedAt: NOW,
    published: { head: HEAD, line: "" },
  });
  const s3 = createFakeRunFileObjects();
  const storage = { root, ...(bucket ? { objects: () => s3 } : {}) };
  const files = createEvidenceStore({ store: db, ...storage });
  const remote = {
    state: "merged" as Change["state"] | "unknown",
    asked: 0,
  };
  const paws = {
    db,
    s3,
    storage,
    remote,
    async add(result: EvidenceUploadResult | "waiting" | null = CONFIRMED, pullRequest = 1) {
      const { id, sha256 } = await files.save({
        itemId: "ENG-7",
        runId: run.id,
        checkId: "proof",
        attempt: 1,
        displayName: "shot.png",
        headCommit: HEAD,
        source: new Blob([PNG]),
      });
      if (result) await paws.upload(id, sha256, result, pullRequest);
      return { id, sha256 };
    },
    async upload(
      id: string,
      sha256: string,
      result: EvidenceUploadResult | "waiting",
      pullRequest = 1,
    ) {
      await db.run(function* (q) {
        yield* addEvidenceUploadsSteps(q, {
          itemId: "ENG-7",
          destination: REPOSITORY,
          pullRequest,
          files: [{ id, sha256 }],
          now: NOW,
        });
        const upload = (yield* listEvidenceUploadsSteps(q, ["ENG-7"])).find(
          (row) =>
            row.evidenceId === id && row.sha256 === sha256 && row.pullRequest === pullRequest,
        )!;
        if (result === "waiting") return;
        const attempt = { uploadId: upload.id, attempt: 1 };
        yield* startEvidenceUploadSteps(q, attempt, NOW);
        yield* finishEvidenceUploadSteps(q, attempt, result, NOW);
      });
    },
    async item(state: WorkItemState) {
      await db.run((q) =>
        q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, "ENG-7"))),
      );
    },
    clean: (perStep?: number, signal = new AbortController().signal) =>
      deleteUploadedCopies({
        store: db,
        storage,
        hostFor: async (_item, repository) =>
          repository === REPOSITORY
            ? {
                changes: {
                  read: async (ref: { number: number }) => {
                    remote.asked++;
                    return (
                      remote.state === "unknown"
                        ? { state: "unavailable", message: "No answer.", retryAt: null }
                        : { state: "ready", value: { ref, state: remote.state } }
                    ) as HostAnswer<Change | null>;
                  },
                } as never,
              }
            : null,
        now: () => NOW + 1,
        signal,
        ...(perStep ? { perStep } : {}),
      }),
    kept: async (id: string) =>
      existsSync(path.join(root, id)) && !(await getEvidence(db, id))!.copyDeletedAt,
    show: async (id: string) =>
      (await handleEvidenceRequest(new Request(`http://paws.test/api/evidence/${id}`), {
        store: db,
        ...storage,
        sessionIds: ["ses_1"],
      }))!,
  };
  await paws.item("merged");
  await saveDeletesUploadedEvidence(db, true, NOW);
  return paws;
}

test("a confirmed copy of finished work goes, its record stays and leads to the pull request", async () => {
  const f = await setup();
  const shot = await f.add();
  const before = await getEvidence(f.db, shot.id);
  expect(await f.clean()).toBe(1);
  expect(existsSync(path.join(f.storage.root, shot.id))).toBe(false);
  expect(await getEvidence(f.db, shot.id)).toEqual({ ...before!, copyDeletedAt: NOW + 1 });
  const response = await f.show(shot.id);
  expect(response.status).toBe(410);
  expect(await response.json()).toEqual({
    error: "Paws deleted its copy. The file is on the pull request.",
    url: LINK,
  });
  expect(await f.clean()).toBe(0);
});

test("copies in a bucket go too, over several steps and with one question per pull request", async () => {
  const f = await setup({ bucket: true });
  for (let index = 0; index < 5; index++) await f.add();
  const kept = await f.add(null);
  expect(await f.clean(10)).toBe(5);
  expect(f.remote.asked).toBe(1);
  expect([...f.s3.objects.keys()].every((key) => key.includes(kept.id))).toBe(true);
  expect(f.s3.objects.size).toBe(1);

  for (let index = 0; index < 5; index++) await f.add();
  expect(await f.clean(2)).toBe(5);
  expect(f.s3.objects.size).toBe(1);
});

test("a pull request closed without a merge counts, an open or unknown one doesn't", async () => {
  const f = await setup();
  const shot = await f.add();
  for (const state of ["open", "unknown"] as const) {
    f.remote.state = state;
    expect(await f.clean()).toBe(0);
    expect(await f.kept(shot.id)).toBe(true);
  }
  f.remote.state = "closed";
  expect(await f.clean()).toBe(1);
});

test("work that is still going keeps its copies", async () => {
  const f = await setup();
  const shot = await f.add();
  await f.item("running");
  expect(await f.clean()).toBe(0);
  expect(await f.kept(shot.id)).toBe(true);
  await f.item("cancelled");
  expect(await f.clean()).toBe(1);
});

test("only a file that this pull request confirmed with a link goes", async () => {
  const f = await setup();
  const stays = [
    await f.add(null),
    await f.add("waiting"),
    await f.add({ state: "uncertain", error: "Cut off." }),
    await f.add({ state: "unsupported", error: "Too large." }),
    await f.add({ state: "failed", error: "Refused." }),
    await f.add({ state: "confirmed", url: "/not-a-link", hostId: "x" }),
    await f.add(CONFIRMED, 2),
  ];
  const changed = await f.add(null);
  await f.upload(changed.id, "0".repeat(64), CONFIRMED);
  for (const { id } of [...stays, changed]) expect(await f.kept(id)).toBe(true);
  expect(await f.clean()).toBe(0);
  for (const { id } of [...stays, changed]) expect(await f.kept(id)).toBe(true);
});

test("a copy with another upload still open stays until that one has ended", async () => {
  const f = await setup();
  const shot = await f.add();
  await f.upload(shot.id, shot.sha256, "waiting", 2);
  expect(await f.clean()).toBe(0);
  expect(await f.kept(shot.id)).toBe(true);
});

test("a picture that a person sent back stays, one that they accepted afterwards goes", async () => {
  const f = await setup();
  const shot = await f.add();
  const answer =
    (questionId: string, outcome: pgSchema.VisualReviewOutcome, answeredAt: number) => (q: Q) =>
      q.orm.insert(q.t.visualReview).values({
        questionId,
        itemId: "ENG-7",
        checkId: "proof",
        evidenceIds: [shot.id],
        createdAt: answeredAt,
        outcome,
        answeredBy: "ada",
        answeredAt,
      });
  await seed(f.db, answer("q-1", "changes_requested", NOW));
  expect(await f.clean()).toBe(0);
  expect(await f.kept(shot.id)).toBe(true);
  await seed(f.db, answer("q-2", "accepted", NOW + 1));
  expect(await f.clean()).toBe(1);
});

test("stored content that another file also uses stays", async () => {
  const f = await setup({ bucket: true });
  const shot = await f.add();
  const [key] = f.s3.objects.keys();
  const prefix = key!.slice(0, key!.lastIndexOf("/"));
  await saveEvidenceObject(f.db, { id: "other", prefix, sizeBytes: PNG.length, storedAt: NOW });
  expect(await f.clean()).toBe(0);
  expect(f.s3.objects.size).toBe(1);
  expect((await f.show(shot.id)).status).toBe(200);
});

test("a file that is also a work file stays", async () => {
  const f = await setup();
  const shot = await f.add();
  await seed(f.db, (q) =>
    q.orm.insert(q.t.workItemFile).values({
      id: shot.id,
      itemId: "ENG-7",
      direction: "input",
      source: "person",
      filename: "shot.png",
      mediaType: "image/png",
      sizeBytes: PNG.length,
      sha256: shot.sha256,
      createdAt: NOW,
    }),
  );
  expect(await f.clean()).toBe(0);
  expect(await f.kept(shot.id)).toBe(true);
});

test("nothing goes while the setting is off, and turning it off stops the next run", async () => {
  const f = await setup();
  const first = await f.add();
  await saveDeletesUploadedEvidence(f.db, false, NOW);
  expect(await f.clean()).toBe(0);
  expect(f.remote.asked).toBe(0);
  expect(await f.kept(first.id)).toBe(true);
});

test("a run that broke off before or after removing the file is finished by the next one", async () => {
  const f = await setup();
  const [before, after] = [await f.add(), await f.add()];
  await expect(f.clean(undefined, AbortSignal.abort())).rejects.toThrow();
  expect(await f.kept(before.id)).toBe(true);
  rmSync(path.join(f.storage.root, after.id));
  expect(await f.clean()).toBe(2);
  for (const { id } of [before, after]) expect((await f.show(id)).status).toBe(410);
});

test("a file that can't be removed stays recorded as kept and doesn't stop the others", async () => {
  const f = await setup({ bucket: true });
  const broken = await f.add();
  const fine = await f.add();
  const remove = f.s3.delete.bind(f.s3);
  f.s3.delete = async (key: string) => {
    if (key.includes(broken.id)) throw new Error("The bucket doesn't answer.");
    await remove(key);
  };
  expect(await f.clean()).toBe(1);
  expect((await f.show(broken.id)).status).toBe(200);
  expect((await f.show(fine.id)).status).toBe(410);
  f.s3.delete = remove;
  expect(await f.clean()).toBe(1);
});

test("a deleted copy is never sent to another pull request", async () => {
  const f = await setup();
  const [gone, kept] = [await f.add(), await f.add(null)];
  await f.db.run((q) => recordCopyDeletedSteps(q, gone.id, NOW));
  const uploads = await f.db.run(function* (q) {
    const ref = { repository: REPOSITORY, number: 2 };
    yield* uploadPullRequestEvidenceSteps(q, { itemId: "ENG-7", ref }, NOW);
    return yield* listEvidenceUploadsSteps(q, ["ENG-7"]);
  });
  expect(uploads.filter((row) => row.pullRequest === 2).map((row) => row.evidenceId)).toEqual([
    kept.id,
  ]);
});
