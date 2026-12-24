import { test, expect, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { AgentSessionSupport } from "../src/plugins";
import { writeFileSessionBundle, restoreFileSessionBundle } from "../src/runner-worker";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "session-files-"));
  roots.push(root);
  const home = join(root, "home");
  mkdirSync(home);
  return { home, bundle: join(root, "bundle"), cwd: "/work", sessionId: "id" };
}
const support: AgentSessionSupport = {
  kind: "files",
  validId: (id) => id === "id",
  find(list, { sessionId }) {
    return list(".sample").includes(sessionId) ? [".sample/" + sessionId] : null;
  },
  accepts: () => true,
};
test.skipIf(process.platform !== "linux")(
  "a file plugin can move a session without receiving either home",
  async () => {
    const source = fixture();
    mkdirSync(join(source.home, ".sample"));
    writeFileSync(join(source.home, ".sample/id"), "turn");
    const output = openSync(source.bundle, "w");
    try {
      const bundle = await writeFileSessionBundle(support, { ...source, output, maxBytes: 4096 });
      expect(bundle?.files).toEqual([".sample/id"]);
      const { home } = fixture();
      await restoreFileSessionBundle(support, { ...source, ...bundle!, home });
      expect(readFileSync(join(home, ".sample/id"), "utf8")).toBe("turn");
    } finally {
      closeSync(output);
    }
  },
);
for (const path of ["../escape", ".codex/auth.json", ".claude/.credentials.json"]) {
  test.skipIf(process.platform !== "linux")(
    "core refuses " + path + " even with a permissive plugin",
    async () => {
      const target = fixture();
      const bytes = gzipSync(JSON.stringify({ path, mode: 384, data: "eA==" }) + "\n");
      writeFileSync(target.bundle, bytes);
      await expect(
        restoreFileSessionBundle(
          { ...support, find: () => [path] },
          {
            ...target,
            sizeBytes: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        ),
      ).rejects.toThrow();
      expect(existsSync(join(target.home, path))).toBe(false);
    },
  );
}
