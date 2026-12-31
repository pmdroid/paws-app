import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  listEvidenceSteps,
  listOutbox,
  recordCopyDeletedSteps,
  recordSessionActivitySteps,
} from "../src/db";
import { createEvidenceStore } from "../src/evidence";
import { createEvidenceArtifactPublisher, evidenceSectionUrl, evidenceThoughts } from "../src/loop";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { postedTexts, startTestWork, testIssue } from "./start-work";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

async function setup() {
  const { db, close } = await tempStore();
  const home = tempHome();
  const item = await startTestWork(db, testIssue("ENG-7"));
  const store = createEvidenceStore({ store: db, root: join(home, "evidence") });
  const publisher = createEvidenceArtifactPublisher({
    store: db,
    itemId: item.id,
    sessionId: item.sessionId!,
    evidence: store,
    publicUrl: "https://paws.example",
  });
  const publish = async (index: number, headCommit: string) => {
    const bytes = new Uint8Array([...PNG, index]);
    await (
      await publisher
    ).publish(
      {
        path: `shot-${index}.png`,
        displayName: `shot-${index}.png`,
        mimeType: "image/png",
        bytes: new Blob([bytes]),
        sizeBytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
      {
        itemId: item.id,
        runId: "run",
        worktreePath: home,
        role: "implementer",
        signal: new AbortController().signal,
        evidence: { checkId: "visual-proof", attempt: 1, headCommit },
      },
    );
  };
  const link = evidenceSectionUrl("https://paws.example", item)!;
  return {
    db,
    item,
    publish,
    link,
    async cleanup() {
      await close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

test("16 screenshots of a check post one thought with the count and the link, once per head", async () => {
  const f = await setup();
  try {
    const head = "a".repeat(40);
    const outbox = await listOutbox(f.db);
    for (let index = 0; index < 16; index++) await f.publish(index, head);
    expect(await listOutbox(f.db)).toEqual(outbox);
    for (let round = 0; round < 2; round++)
      for (const { key, body } of await evidenceThoughts(f.db, {
        itemId: f.item.id,
        checkIds: ["visual-proof", "no-files"],
        head,
        link: f.link,
      }))
        await f.db.transaction((q) =>
          recordSessionActivitySteps(q, {
            sessionId: f.item.sessionId!,
            itemId: f.item.id,
            kind: "thought",
            body,
            sourceKey: `post:${key}`,
            now: Date.now(),
          }),
        );
    expect(await postedTexts(f.db, "thought")).toEqual([
      {
        itemId: f.item.id,
        kind: "thought",
        body: `Closeout evidence for \`visual-proof\`: 16 screenshots. See them in Paws: ${f.link}`,
      },
    ]);
    expect(f.link).toBe("https://paws.example/dashboard/issues/ENG-7#evidence-gallery");
  } finally {
    await f.cleanup();
  }
});

test("work that is opened again makes a new file in place of a deleted copy", async () => {
  const f = await setup();
  try {
    const head = "a".repeat(40);
    await f.publish(1, head);
    await f.publish(1, head);
    const [first, ...others] = await f.db.run((q) => listEvidenceSteps(q, f.item.id));
    expect(others).toEqual([]);
    await f.db.run((q) => recordCopyDeletedSteps(q, first!.id, Date.now()));
    await f.publish(1, head);
    await f.publish(1, head);
    const rows = await f.db.run((q) => listEvidenceSteps(q, f.item.id));
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => !row.copyDeletedAt)).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});
