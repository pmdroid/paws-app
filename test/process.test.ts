import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILE_RETIRED, ensureLayout, pawsPaths } from "../src/config";
import { startPaws } from "../src/index";
import { EXECUTION_TAG_ENV } from "../src/process";
import { migratedHome, tempHome } from "./helpers";
import { localEnv, openLocalPaws, ownPage } from "./local-paws";

describe("process", () => {
  test("startPaws migrates and serves health", async () => {
    const home = await migratedHome();
    const paws = await startPaws({ PAWS_HOME: home, PAWS_PORT: "0", PAWS_HOST: "127.0.0.1" });
    try {
      const health = await fetch(`http://${paws.server.hostname}:${paws.server.port}/health`);
      expect(health.status).toBe(200);
      expect(paws.paths.pgliteDir.startsWith(home)).toBe(true);
    } finally {
      await paws.stop();
    }
  });

  test.each([
    ["", {}],
    [
      " under a runner execution tag",
      { [EXECUTION_TAG_ENV]: "0123456789abcdef/01M5K8188B83E8PASBBBTXAF2S" },
    ],
  ])("bun src/index.ts prints ready%s", async (_name, tag: Record<string, string>) => {
    const home = await migratedHome();
    const env: Record<string, string | undefined> = {
      ...process.env,
      PAWS_HOME: home,
      PAWS_PORT: "0",
      PAWS_HOST: "127.0.0.1",
    };
    for (const key of [
      "PAWS_EXECUTION",
      "LINEAR_ACCESS_TOKEN",
      "LINEAR_REFRESH_TOKEN",
      "LINEAR_CLIENT_ID",
      "LINEAR_CLIENT_SECRET",
      "LINEAR_WEBHOOK_SECRET",
      "PAWS_PUBLIC_URL",
    ]) {
      delete env[key];
    }
    const proc = Bun.spawn(["bun", "src/index.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...env, ...tag },
      stdout: "pipe",
      stderr: "pipe",
    });
    const text = await readUntil(proc, "dashboard http://127.0.0.1:", 15_000);
    proc.kill();
    await proc.exited;
    expect(text).toContain("paws ready · http://127.0.0.1:");
    expect(text).toContain("dashboard http://127.0.0.1:");
    expect(text).toMatch(/dashboard http:\/\/127\.0\.0\.1:\d+\/dashboard/);
  });

  test("a config.toml left in the home refuses startup without PAWS_DATABASE_URL", async () => {
    const home = tempHome();
    writeFileSync(
      join(home, "config.toml"),
      '[database]\nurl = "postgres://file@localhost/paws"\n',
    );
    await expect(startPaws({ PAWS_HOME: home, PAWS_PORT: "0" })).rejects.toThrow(
      CONFIG_FILE_RETIRED,
    );
    expect(existsSync(join(home, "config.toml"))).toBe(true);
    expect(existsSync(pawsPaths(home).pgliteDir)).toBe(false);
  });

  test("without PAWS_DATABASE_URL Paws opens PGlite and listens on loopback", async () => {
    const home = await migratedHome();
    ensureLayout(pawsPaths(home));
    const paws = await startPaws({ ...localEnv(home), PAWS_HOST: "0.0.0.0" });
    try {
      expect(paws.server.hostname).toBe("127.0.0.1");
      const base = `http://${paws.server.hostname}:${paws.server.port}`;
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      const status = await (await openLocalPaws(paws.server)).request("/api/issues");
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({ source: "live" });
      const hidden = await fetch(`${base}/webhooks/linear`, {
        method: "POST",
        headers: ownPage(base),
      });
      expect(hidden.status).toBe(404);
    } finally {
      await paws.stop();
    }
  });
});

async function readUntil(proc: Bun.Subprocess, needle: string, timeoutMs: number): Promise<string> {
  const stdout = proc.stdout;
  if (stdout === undefined || typeof stdout === "number") {
    throw new Error("stdout was not piped");
  }
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (!text.includes(needle)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error(`timed out waiting for ${needle}: ${text}`)), remaining);
      }),
    ]);
    if (chunk.done) break;
    text += decoder.decode(chunk.value);
  }
  return text;
}
