import { test } from "bun:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { probeRunnerWorker } from "./local/runner-worker";
import { scratchDirectory } from "./local/scratch";
import { EXECUTION_TAG_ENV } from "../src/process";

test("worker publications stay hidden until the file is private", async () => {
  const root = scratchDirectory("paws-worker-publication-");
  const source = fileURLToPath(new URL("../src/runner-worker/index.ts", import.meta.url));
  const dependencies = ["acp", "runner-execution", "runner-answers", "install"].map((name) => ({
    name,
    path: fileURLToPath(new URL(`../src/${name}/index.ts`, import.meta.url)),
  }));
  const observations: string[] = [];
  let instrumented = false;
  const tag = process.env[EXECUTION_TAG_ENV];
  delete process.env[EXECUTION_TAG_ENV];
  try {
    const build = await Bun.build({
      entrypoints: [source],
      target: "bun",
      outdir: join(root, "compiled"),
      naming: "worker.mjs",
      external: dependencies.map((entry) => entry.path),
      plugins: [
        {
          name: "observe-publication",
          setup(builder) {
            builder.onLoad({ filter: /runner-worker\/index\.ts$/ }, async ({ path }) => {
              const original = dependencies.reduce(
                (contents, entry) =>
                  contents.replace(`from "../${entry.name}"`, `from ${JSON.stringify(entry.path)}`),
                await Bun.file(path).text(),
              );
              const guard = "    fchmodSync(fd, 0o600);";
              assert.equal(original.split(guard).length - 1, 1);
              instrumented = true;
              return {
                loader: "ts",
                contents: original.replace(
                  guard,
                  `    if (name === "result.json" || name.startsWith(".result-") || name === "events.jsonl" || name.startsWith(".events-")) {
      try {
        const visible = openSync(join(directory, name.includes("result") ? "result.json" : "events.jsonl"), constants.O_RDONLY | constants.O_NOFOLLOW);
        closeSync(visible);
        throw new Error("Runner publication visible before it is private");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
` + guard,
                ),
              };
            });
          },
        },
      ],
    });
    assert(build.success, JSON.stringify(build.logs));
    assert(instrumented);
    const worker = await import(pathToFileURL(build.outputs[0]!.path).href);
    await probeRunnerWorker(
      join(root, "probe"),
      (name, passed) => {
        assert(passed, name);
        observations.push(name);
      },
      worker.executeRunnerCommand,
    );
    assert.equal(observations.length, 17);
  } finally {
    if (tag !== undefined) process.env[EXECUTION_TAG_ENV] = tag;
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
