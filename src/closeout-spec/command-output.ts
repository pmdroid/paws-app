import { StringDecoder } from "node:string_decoder";
import { CLOSEOUT_LIVE_OUTPUT_MAX_BYTES } from "../runner-protocol";
import { credentialSecrets } from "./run/env";
import { createStreamScrubber } from "./run/scrub";

const INTERVAL_MS = 15_000;

export type LiveCommandOutput = {
  tail: string;
  bytes: number;
  elapsedMs: number;
};

export function trackCommandOutput(publish: (output: LiveCommandOutput) => void) {
  const secrets = credentialSecrets();
  let started: number | undefined;
  let tail = "";
  let tailBytes = 0;
  let bytes = 0;
  let sentBytes = 0;
  let sentAt = 0;
  return {
    stream() {
      const decoder = new StringDecoder("utf8");
      const scrubber = createStreamScrubber(secrets);
      return (chunk: Buffer) => {
        bytes += chunk.length;
        const text = scrubber.push(decoder.write(chunk));
        tail += text;
        tailBytes += Buffer.byteLength(text);
        let excess = tailBytes - CLOSEOUT_LIVE_OUTPUT_MAX_BYTES;
        if (excess <= 0) return;

        let start = 0;
        while (excess > 0) {
          const code = tail.codePointAt(start)!;
          excess -= code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
          start += code < 0x10000 ? 1 : 2;
        }
        // A final newline terminates the oversized line itself.
        const newline = tail.indexOf("\n", start);
        if (tail[start - 1] !== "\n" && newline >= 0 && newline < tail.length - 1) {
          excess -= Buffer.byteLength(tail.slice(start, newline + 1));
          start = newline + 1;
        }
        tail = tail.slice(start);
        tailBytes = CLOSEOUT_LIVE_OUTPUT_MAX_BYTES + excess;
      };
    },
    watch() {
      const start = (started ??= performance.now());
      const timer = setInterval(() => {
        const elapsed = performance.now() - start;
        if (bytes === sentBytes || elapsed - sentAt < INTERVAL_MS) return;
        sentAt = elapsed;
        sentBytes = bytes;
        publish({ tail, bytes, elapsedMs: Math.floor(elapsed) });
      }, INTERVAL_MS);
      return () => clearInterval(timer);
    },
  };
}
