import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { executableFromArchive, validateToolOutput } from "./tool-safety";

function entry(name: string, content: string, type = "0") {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write(Buffer.byteLength(content).toString(8).padStart(11, "0"), 124);
  header.write(type, 156);
  header.fill(32, 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  const data = Buffer.alloc(Math.ceil(Buffer.byteLength(content) / 512) * 512);
  data.write(content);
  return Buffer.concat([header, data]);
}
const archive = (...entries: Buffer[]) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

test("archive selects one exact regular file, not a link, duplicate or prefix", () => {
  const good = archive(entry("LICENSE", "license"), entry("scanner", "executable"));
  expect(executableFromArchive(good, "scanner", 100).toString()).toBe("executable");
  for (const bad of [
    archive(entry("scanner", "x"), entry("scanner", "y")),
    archive(entry("scanner", "", "2")),
    archive(entry("dir/scanner", "x")),
    archive(entry("scanner", "x".repeat(101))),
  ])
    expect(() => executableFromArchive(bad, "scanner", 100)).toThrow(
      "one bounded regular executable",
    );
  const digest = createHash("sha256").update(good).digest("hex");
  expect(digest).toHaveLength(64);
});

test("scanner stdout rejects secret-bearing unknown fields before persistence", () => {
  const marker = "synthetic-secret-marker";
  const fields = [
    { name: "File", type: "string" },
    { name: "StartLine", type: "integer" },
  ] as const;
  const ok = validateToolOutput(Buffer.from(`[{"File":"src/main.ts","StartLine":2}]`), [...fields]);
  expect(ok.toString()).toBe('[{"File":"src/main.ts","StartLine":2}]');
  for (const raw of [
    marker,
    JSON.stringify([{ File: "src/main.ts", StartLine: 2, Secret: marker }]),
    JSON.stringify([{ File: "src/main.ts", StartLine: marker }]),
  ]) {
    expect(() => validateToolOutput(Buffer.from(raw), [...fields])).toThrow(
      "declared safe JSON rows",
    );
    try {
      validateToolOutput(Buffer.from(raw), [...fields]);
    } catch (error) {
      expect(String(error)).not.toContain(marker);
    }
  }
});
