import { expect, spyOn, test } from "bun:test";
import { trackCommandOutput } from "./command-output";

const mib = 1024 * 1024;
const line = "x".repeat(299) + "\n";
const oversizedLine = "x" + "é".repeat(mib - 2) + "✓";

test.each([
  [line.repeat(1024), line.repeat(1024)],
  [line.repeat(10_485) + "z".repeat(228), line.repeat(3494) + "z".repeat(228)],
  [oversizedLine, "é".repeat(mib / 2 - 2) + "✓"],
  ["before ghp_" + "q".repeat(36) + "\nafter\n", "before [redacted]\nafter\n"],
])("publishes the retained scrubbed output", (input, expected) => {
  const timer = spyOn(globalThis, "setInterval").mockReturnValue(0 as never);
  const now = spyOn(performance, "now").mockReturnValue(0);
  try {
    const published: string[] = [];
    const output = trackCommandOutput(({ tail }) => published.push(tail));
    const push = output.stream();
    const bytes = Buffer.from(input);
    for (let offset = 0; offset < bytes.length; offset += 65_535)
      push(bytes.subarray(offset, offset + 65_535));
    output.watch();
    const [tick, interval] = timer.mock.calls[0]!;
    expect(interval).toBe(2_000);
    // Invariant: A timer firing slightly early must not defer the first output to a second tick.
    now.mockReturnValue(1_999);
    tick();
    expect(published.map((text) => Buffer.byteLength(text))).toEqual([Buffer.byteLength(expected)]);
    expect(published[0] === expected).toBe(true);
    now.mockReturnValue(4_000);
    tick();
    expect(published).toHaveLength(1);
  } finally {
    timer.mockRestore();
    now.mockRestore();
  }
});
