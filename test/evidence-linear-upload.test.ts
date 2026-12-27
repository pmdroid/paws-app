import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { getEvidence, insertQueuedItem, listOutbox } from "../src/db";
import { createEvidenceStore } from "../src/evidence";
import { createEvidenceArtifactPublisher } from "../src/loop";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBM_HEAD = Buffer.from([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
]);

function sized(head: Buffer, bytes: number): Buffer {
  const buffer = Buffer.alloc(bytes, 1);
  head.copy(buffer);
  return buffer;
}

test("the publisher stores a baseline screenshot as a baseline, refuses a baseline video, and posts nothing", async () => {
  const home = tempHome();
  const { db, close } = await tempStore();
  try {
    await insertQueuedItem(db, { id: "item" });
    const publisher = await createEvidenceArtifactPublisher({
      store: db,
      evidence: createEvidenceStore({ store: db, root: join(home, "evidence") }),
      publicUrl: "https://paws.example",
      itemId: "item",
      sessionId: "session",
    });
    const publish = async (
      displayName: string,
      mimeType: string,
      bytes: Buffer,
      baseline = false,
    ) => {
      const { url } = await publisher.publish(
        {
          path: displayName,
          displayName,
          mimeType,
          sizeBytes: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: new Blob([bytes]),
        },
        {
          itemId: "item",
          runId: "run-1",
          worktreePath: home,
          role: "implementer",
          signal: new AbortController().signal,
          evidence: {
            checkId: "visual-proof",
            attempt: 1,
            headCommit: "a".repeat(40),
            ...(baseline ? { baseline } : {}),
          },
        },
      );
      return await getEvidence(db, url.split("/").at(-1)!);
    };
    expect((await publish("main.png", "image/png", sized(PNG_HEAD, 64), true))?.baseline).toBe(
      true,
    );
    expect((await publish("branch.png", "image/png", sized(PNG_HEAD, 65)))?.baseline).toBe(false);
    await expect(publish("main.webm", "video/webm", sized(WEBM_HEAD, 64), true)).rejects.toThrow(
      "baseline marks only PNG, JPEG or WebP screenshots",
    );
    expect(await listOutbox(db)).toEqual([]);
  } finally {
    await close();
    rmSync(home, { recursive: true, force: true });
  }
});
