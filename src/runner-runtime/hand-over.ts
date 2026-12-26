import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  RUN_BUNDLE_CHUNK_BYTES,
  type RunBundleChunk,
  type RunBundleFinish,
  type RunPublication,
} from "../runner-protocol";

const FIRST_PAUSE_MS = 200;
const LONGEST_PAUSE_MS = 5_000;

export type PublicationAnswer = Exclude<RunPublication, { state: "waiting" }>;
export type HandOverChannel = Readonly<{
  upload(chunk: RunBundleChunk): Promise<{ offset: number }>;
  finish(finish: RunBundleFinish): Promise<{ id: string }>;
  publication(receiptId: string): Promise<RunPublication>;
  signal: AbortSignal;
}>;
type Sealed = "sizeBytes" | "sha256";
type Described<T> = T extends RunBundleFinish ? Omit<T, Sealed> : never;

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Why: `progress` outlives a failed attempt, so the next one continues where Paws stopped storing.
export async function handOver(
  channel: HandOverChannel,
  commits: Described<RunBundleFinish>,
  bundle: Buffer,
  progress = { offset: 0 },
): Promise<string> {
  const at =
    commits.kind === "rebase"
      ? { kind: commits.kind, sequence: commits.sequence }
      : { kind: commits.kind, generation: commits.generation, sequence: commits.sequence };
  while (progress.offset < bundle.length) {
    const { offset } = progress;
    const part = bundle.subarray(offset, offset + RUN_BUNDLE_CHUNK_BYTES);
    const data = Buffer.from(part).toString("base64");
    const stored = await channel.upload({ ...at, offset, sha256: digest(part), data });
    if (stored.offset <= offset) throw new Error("Paws did not advance the bundle upload");
    progress.offset = stored.offset;
  }
  const sealed = { sizeBytes: bundle.length, sha256: digest(bundle) };
  return (await channel.finish({ ...commits, ...sealed })).id;
}

export async function publicationAnswer(
  channel: HandOverChannel,
  receiptId: string,
  limitMs = Number.POSITIVE_INFINITY,
): Promise<PublicationAnswer | null> {
  let waited = 0;
  for (let pause = FIRST_PAUSE_MS; ; pause = Math.min(pause * 2, LONGEST_PAUSE_MS)) {
    channel.signal.throwIfAborted();
    const publication = await channel.publication(receiptId);
    if (publication.state !== "waiting") return publication;
    if (waited >= limitMs) return null;
    await sleep(pause, undefined, { signal: channel.signal });
    waited += pause;
  }
}
