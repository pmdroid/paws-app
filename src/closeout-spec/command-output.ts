import { StringDecoder } from "node:string_decoder";
import { credentialSecrets } from "./run/env";
import { createStreamScrubber } from "./run/scrub";

const INTERVAL_MS = 15_000;
const TAIL_CHARS = 4_000;
const TAIL_LINES = 20;

export type LiveCommandOutput = {
  tail: string;
  bytes: number;
  elapsedMs: number;
};

export function trackCommandOutput(publish: (output: LiveCommandOutput) => void) {
  const secrets = credentialSecrets();
  let started: number | undefined;
  let tail = "";
  let bytes = 0;
  let sentBytes = 0;
  let sentAt = 0;
  return {
    stream() {
      const decoder = new StringDecoder("utf8");
      const scrubber = createStreamScrubber(secrets);
      return (chunk: Buffer) => {
        bytes += chunk.length;
        tail = (tail + scrubber.push(decoder.write(chunk))).slice(-TAIL_CHARS);
      };
    },
    watch() {
      const start = (started ??= performance.now());
      const timer = setInterval(() => {
        const elapsed = performance.now() - start;
        if (bytes === sentBytes || elapsed - sentAt < INTERVAL_MS) return;
        sentAt = elapsed;
        sentBytes = bytes;
        const lines = tail.split("\n");
        const count = tail.endsWith("\n") ? TAIL_LINES + 1 : TAIL_LINES;
        publish({ tail: lines.slice(-count).join("\n"), bytes, elapsedMs: Math.floor(elapsed) });
      }, INTERVAL_MS);
      return () => clearInterval(timer);
    },
  };
}
