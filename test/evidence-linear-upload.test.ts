import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactSnapshot, PublishArtifactContext } from "../src/acp";
import { FakeClock } from "../src/core";
import { getEvidence, insertQueuedItem, listOutbox, OutboxDispatcher, type Db } from "../src/db";
import { createEvidenceStore } from "../src/evidence";
import { createFakeTracker, createLinearFileTransfer } from "../src/linear";
import { createEvidenceArtifactPublisher, deliverLinearOutbox } from "../src/loop";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const MB = 1024 * 1024;
const ASSET = "https://uploads.linear.app/workspace/evidence";
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBM_HEAD = Buffer.from([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
]);

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function sized(head: Buffer, bytes: number): Buffer {
  const buffer = Buffer.alloc(bytes, 1);
  head.copy(buffer);
  return buffer;
}

async function setup(reviewed = true) {
  const home = tempHome();
  homes.push(home);
  const { db, close } = await tempStore();
  await insertQueuedItem(db, { id: "item", sessionKey: "session" });
  const root = join(home, "evidence");
  const store = createEvidenceStore({ store: db, root });
  const uploads: string[] = [];
  const failures = { remaining: 0 };
  const files = createLinearFileTransfer({
    client: {
      async query(_query, variables) {
        uploads.push(String((variables as { filename?: string }).filename));
        return {
          fileUpload: {
            success: true,
            uploadFile: {
              uploadUrl: "https://storage.example/upload",
              assetUrl: ASSET,
              headers: [],
            },
          },
        };
      },
    },
    auth: {
      async ensureFresh() {
        return "token";
      },
    },
    fetch: async () => {
      if (failures.remaining > 0) {
        failures.remaining--;
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 200 });
    },
    maxBytes: 50 * MB,
  });
  const publisher = createEvidenceArtifactPublisher({
    store: db,
    evidence: store,
    publicUrl: "https://paws.example",
    itemId: "item",
    sessionId: "session",
    uploads: true,
    reviewed: async () => reviewed,
  });
  const context: PublishArtifactContext = {
    itemId: "item",
    runId: "run-1",
    worktreePath: home,
    role: "implementer",
    signal: new AbortController().signal,
    evidence: { checkId: "visual-proof", attempt: 1, headCommit: "a".repeat(40) },
  };
  const publish = async (
    displayName: string,
    mimeType: string,
    bytes: Buffer,
    baseline = false,
  ) => {
    const artifact: ArtifactSnapshot = {
      path: displayName,
      displayName,
      mimeType,
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: new Blob([bytes]),
    };
    return (await publisher).publish(
      artifact,
      baseline ? { ...context, evidence: { ...context.evidence!, baseline } } : context,
    );
  };
  const tracker = createFakeTracker();
  const clock = new FakeClock(Date.now());
  const dispatcher = new OutboxDispatcher(db, clock);
  dispatcher.setHandler((row, delivery) =>
    deliverLinearOutbox(row, tracker, async () => {}, delivery, db, { files, root }),
  );
  async function deliver(rounds = 1) {
    for (let round = 0; round < rounds; round++) {
      await dispatcher.tick();
      await dispatcher.idle();
      clock.advance(3_600_000);
    }
  }
  return { db, close, publish, tracker, uploads, failures, deliver };
}

function evidenceId(url: string): string {
  return url.split("/").at(-1)!;
}

async function rows(db: Db) {
  return await listOutbox(db, "session");
}

test("a visual review screenshot is uploaded once and nothing is posted", async () => {
  const f = await setup();
  try {
    const published = await f.publish(
      "Settings → Agents, desktop",
      "image/png",
      sized(PNG_HEAD, 64),
    );
    await f.publish("Settings → Agents, desktop", "image/png", sized(PNG_HEAD, 64));
    expect((await rows(f.db)).map((row) => row.op)).toEqual(["linear.evidence"]);
    expect(f.uploads).toHaveLength(0);

    await f.deliver(3);
    expect(f.uploads).toEqual(["Settings → Agents, desktop"]);
    expect((await rows(f.db)).map((row) => row.status)).toEqual(["sent"]);
    expect((await getEvidence(f.db, evidenceId(published.url)))?.assetUrl).toBe(ASSET);
    expect(f.tracker.progress).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("a baseline screenshot is stored as a baseline, and a baseline video is refused", async () => {
  const f = await setup(false);
  try {
    const published = await f.publish("main.png", "image/png", sized(PNG_HEAD, 64), true);
    expect((await getEvidence(f.db, evidenceId(published.url)))?.baseline).toBe(true);
    const shot = await f.publish("branch.png", "image/png", sized(PNG_HEAD, 65));
    expect((await getEvidence(f.db, evidenceId(shot.url)))?.baseline).toBe(false);
    const refused = await f
      .publish("main.webm", "video/webm", sized(WEBM_HEAD, 64), true)
      .catch((error: unknown) => error);
    expect((refused as Error).message).toBe("baseline marks only PNG, JPEG or WebP screenshots");
  } finally {
    await f.close();
  }
});

test("evidence of a check without a visual review is only stored", async () => {
  const f = await setup(false);
  try {
    await f.publish("shot.png", "image/png", sized(PNG_HEAD, 64));
    expect(await rows(f.db)).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("a failed upload retries through the outbox", async () => {
  const f = await setup();
  try {
    f.failures.remaining = 1;
    const published = await f.publish("clip.webm", "video/webm", sized(WEBM_HEAD, 2 * MB));
    await f.deliver();
    const [failed] = await rows(f.db);
    expect(failed).toMatchObject({ status: "pending", attempts: 1 });
    expect(failed!.error).toContain("HTTP 503");
    expect((await getEvidence(f.db, evidenceId(published.url)))?.assetUrl).toBeNull();

    await f.deliver(3);
    expect((await rows(f.db)).map((row) => row.status)).toEqual(["sent"]);
    expect(f.uploads).toEqual(["clip.webm", "clip.webm"]);
    expect((await getEvidence(f.db, evidenceId(published.url)))?.assetUrl).toBe(ASSET);
    expect(f.tracker.progress).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("an upload that keeps failing gives up on the last attempt", async () => {
  const f = await setup();
  try {
    f.failures.remaining = 100;
    const published = await f.publish("shot.png", "image/png", sized(PNG_HEAD, 64));
    await f.deliver(10);
    expect((await rows(f.db)).map((row) => row.status)).toEqual(["sent"]);
    expect((await getEvidence(f.db, evidenceId(published.url)))?.assetUrl).toBeNull();
    expect(f.tracker.progress).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("files over the inline limits are not uploaded", async () => {
  const f = await setup();
  try {
    await f.publish("walkthrough.webm", "video/webm", sized(WEBM_HEAD, 51 * MB));
    await f.publish("full-page.png", "image/png", sized(PNG_HEAD, 11 * MB));
    expect(await rows(f.db)).toHaveLength(0);
  } finally {
    await f.close();
  }
});
