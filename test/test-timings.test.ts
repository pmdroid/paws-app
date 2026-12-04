import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeTimings } from "../scripts/test-timings";

test("merges per-file medians from three CI timing files", async () => {
  const directory = mkdtempSync(join(tmpdir(), "paws-test-timings-test-"));
  try {
    const fixtures = [
      { "a.test.ts": 90, "b.test.ts": 11 },
      { "a.test.ts": 10, "c.test.ts": 0 },
      { "a.test.ts": 20, "b.test.ts": 20 },
    ];
    const paths = await Promise.all(
      fixtures.map(async (files, index) => {
        const path = join(directory, `${index}.json`);
        await Bun.write(path, JSON.stringify({ version: 1, files }));
        return path;
      }),
    );
    expect(await mergeTimings(paths)).toEqual({
      version: 1,
      files: { "a.test.ts": 20, "b.test.ts": 15.5, "c.test.ts": 0 },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
