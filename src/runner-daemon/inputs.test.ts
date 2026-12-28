import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { RUNNER_INPUT_CHUNK_BYTES, type RunnerCommand } from "../runner-protocol";
import { downloadRunnerInputs } from "./inputs";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const attachment = Buffer.from("Private attachment");
const prompt = Buffer.from("Full prepared prompt 日本語" + "x".repeat(RUNNER_INPUT_CHUNK_BYTES));
const command = {
  id: "command",
  type: "run",
  generation: 1,
  inputFiles: [
    {
      id: 0,
      path: ".paws-inputs/data.txt",
      mimeType: "text/plain",
      sizeBytes: attachment.length,
      sha256: hash(attachment),
    },
  ],
  promptContext: { sizeBytes: prompt.length, sha256: hash(prompt) },
} as unknown as Extract<RunnerCommand, { type: "run" }>;

type Chunk = { commandId: string; offset: number; sha256: string; data: string; fileId?: number };

function serve(alter: (chunk: Chunk) => Chunk = (chunk) => chunk) {
  return async (_channel: "inputs" | "context", body: unknown) => {
    const { offset, fileId } = body as { offset: number; fileId?: number };
    const source = fileId === undefined ? prompt : attachment;
    const bytes = source.subarray(offset, offset + RUNNER_INPUT_CHUNK_BYTES);
    return alter({
      commandId: command.id,
      offset,
      sha256: hash(bytes),
      data: bytes.toString("base64"),
      ...(fileId === undefined ? {} : { fileId }),
    });
  };
}

const grant = async () => "grant";

test("files and a prompt longer than one chunk download whole, with a grant per chunk", async () => {
  let grants = 0;
  const downloaded = await downloadRunnerInputs(
    command,
    async () => `grant-${grants++}`,
    serve(),
    new AbortController().signal,
  );
  expect(Buffer.from(downloaded.inputFiles[0]!).equals(attachment)).toBe(true);
  expect(Buffer.from(downloaded.promptContext!).equals(prompt)).toBe(true);
  expect(grants).toBe(3);
});

test.each<[string, (chunk: Chunk) => Chunk]>([
  ["another command's", (chunk) => ({ ...chunk, commandId: "other" })],
  ["another offset's", (chunk) => ({ ...chunk, offset: chunk.offset + 1 })],
  ["a cut", (chunk) => ({ ...chunk, data: "AAAA" })],
  [
    "a replaced and rehashed",
    (chunk) => {
      const bytes = Buffer.alloc(Buffer.from(chunk.data, "base64").length, 120);
      return { ...chunk, data: bytes.toString("base64"), sha256: hash(bytes) };
    },
  ],
])("%s chunk is refused", async (_name, alter) => {
  await expect(
    downloadRunnerInputs(command, grant, serve(alter), new AbortController().signal),
  ).rejects.toThrow("integrity failed");
});

test("a download stops once its turn is stopped", async () => {
  const stopped = new AbortController();
  const requested: unknown[] = [];
  await expect(
    downloadRunnerInputs(
      command,
      async () => {
        stopped.abort();
        return "grant";
      },
      async (_channel, body) => {
        requested.push(body);
      },
      stopped.signal,
    ),
  ).rejects.toThrow();
  expect(requested).toEqual([]);
});
