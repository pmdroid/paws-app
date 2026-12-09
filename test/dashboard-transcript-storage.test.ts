import { expect, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleStatusRequest } from "../src/dashboard";
import {
  beginImplementRun,
  insertQueuedItem,
  insertRunnerTranscriptSteps,
  sealRunnerTranscriptSteps,
  setRunnerTranscriptUriSteps,
  runnerTranscriptSteps,
} from "../src/db";
import { createRunFileChunks, S3_OBJECT_PREFIXES } from "../src/run-files";
import {
  createFakeRunnerTranscriptObjects,
  createRunnerTranscripts,
  RUNNER_TRANSCRIPT_CHUNK_BYTES,
} from "../src/runner-transcripts";
import { createRunnerWork } from "../src/runner-work";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { withoutForeignKeys } from "./pglite-fixtures";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const record = (message: string) => JSON.stringify({ event: { type: "error", message } }) + "\n";

async function fixture() {
  const { db, close } = await tempStore();
  const home = tempHome();
  const item = await insertQueuedItem(db, { id: "stored-transcript", sessionKey: "visible" });
  const { run } = await beginImplementRun(db, item.id, 1000);
  await withoutForeignKeys(db);
  const objects = createFakeRunnerTranscriptObjects();
  const reads = spyOn(objects, "read");
  const key = Buffer.alloc(32, 7);
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: key,
  });
  const transcripts = createRunnerTranscripts({ store: db, work, objects, key });
  const files = createRunFileChunks({
    store: db,
    kind: "transcript",
    objects,
    key,
    refused: () => {
      throw new Error("Fixture chunk refused");
    },
  });
  const directory = join(home, "runs", run.id);

  return {
    objects,
    reads,
    local(bytes: Buffer) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "acp.jsonl"), bytes);
    },
    removeLocal() {
      rmSync(join(directory, "acp.jsonl"));
    },
    async request(session = "visible") {
      return (await handleStatusRequest(
        new Request(`http://127.0.0.1/api/runs/transcript?run=${run.id}`, {
          headers: { Accept: "application/json" },
        }),
        {
          store: db,
          closeoutHome: home,
          sessionIds: [session],
          readAgentTranscript: (runId: string) => transcripts.readAccepted(runId),
        },
      ))!;
    },
    async upload(generation: number, bytes: Buffer) {
      const row = {
        runId: run.id,
        generation,
        workspaceId: "workspace",
        commandId: `command-${generation}`,
        executionId: `execution-${generation}`,
      };
      await db.run((q) => insertRunnerTranscriptSteps(q, row));
      const prefix = `${S3_OBJECT_PREFIXES.transcripts}/${row.workspaceId}/${row.commandId}/${row.executionId}/chunks`;
      for (let offset = 0; offset < bytes.length; offset += RUNNER_TRANSCRIPT_CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, offset + RUNNER_TRANSCRIPT_CHUNK_BYTES);
        await files.upload(
          run.id,
          {
            generation,
            offset,
            sha256: sha256(chunk),
            data: chunk.toString("base64"),
          },
          bytes.length,
          function* (q) {
            const current = (yield* runnerTranscriptSteps(q, run.id, generation))!;
            return {
              runId: run.id,
              generation,
              prefix,
              sizeBytes: current.sizeBytes,
              open: current.sealedSize === null,
            };
          },
        );
      }
      return async () => {
        await files.verify({ runId: run.id, generation, prefix }, bytes.length, sha256(bytes));
        await db.run(function* (q) {
          yield* sealRunnerTranscriptSteps(q, {
            runId: run.id,
            generation,
            sizeBytes: bytes.length,
            sha256: sha256(bytes),
          });
          yield* setRunnerTranscriptUriSteps(
            q,
            run.id,
            generation,
            `paws-run-file:transcript/${prefix}`,
          );
        });
      };
    },
    async dispose() {
      reads.mockRestore();
      await close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("sealed encrypted transcript matches the local response", async () => {
  const f = await fixture();
  try {
    const bytes = Buffer.from(record("stored"));
    await (
      await f.upload(1, bytes)
    )();
    f.reads.mockClear();
    f.local(bytes);
    const local = await (await f.request()).json();
    expect(local).toHaveLength(1);
    expect(f.reads).not.toHaveBeenCalled();
    f.removeLocal();
    expect(await (await f.request()).json()).toEqual(local);
    expect(f.reads).toHaveBeenCalledTimes(1);
  } finally {
    await f.dispose();
  }
});

test("open encrypted transcript includes both accepted chunks across a record boundary", async () => {
  const f = await fixture();
  try {
    const boundary = RUNNER_TRANSCRIPT_CHUNK_BYTES;
    const first = record("first");
    const second = record("second 🐾");
    const padding = boundary - Buffer.byteLength(first + second.split("🐾")[0]!) - 1;
    await f.upload(1, Buffer.from(first + " ".repeat(padding) + second));
    const response = await f.request();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      expect.objectContaining({ text: "first" }),
      expect.objectContaining({ text: "second 🐾" }),
    ]);
    expect(f.reads).toHaveBeenCalledTimes(2);
  } finally {
    await f.dispose();
  }
});

test("sealed and open transcript generations are returned in generation order", async () => {
  const f = await fixture();
  try {
    await f.upload(3, Buffer.from(record("open")));
    await (
      await f.upload(1, Buffer.from(record("sealed")))
    )();
    expect(await (await f.request()).json()).toEqual([
      expect.objectContaining({ text: "sealed" }),
      expect.objectContaining({ text: "open" }),
    ]);
  } finally {
    await f.dispose();
  }
});

test("transcript storage is skipped when the caller cannot see the session", async () => {
  const f = await fixture();
  try {
    await f.upload(1, Buffer.from(record("private")));
    expect((await f.request("other")).status).toBe(404);
    expect(f.reads).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

test("a storage read error returns an empty transcript and logs once", async () => {
  const f = await fixture();
  const journal = spyOn(console, "error").mockImplementation(() => {});
  try {
    await f.upload(1, Buffer.from(record("available")));
    await f.upload(2, Buffer.from(record("missing")));
    f.objects.objects.delete(f.objects.writes.at(-1)!);
    const response = await f.request();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
    expect(journal).toHaveBeenCalledTimes(1);
    expect(journal.mock.calls[0]?.[0]).toContain("operation=transcript.readAccepted");
  } finally {
    journal.mockRestore();
    await f.dispose();
  }
});
