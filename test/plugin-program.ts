import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PluginSettingsDeclaration } from "../src/plugins";
import { tempHome } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { storePlugin } from "./packaged-plugin";
import { pgliteServer } from "./pglite";
import { waitFor } from "./wait-for";

type Cleanups = (() => unknown)[];
export const PACKAGE = "@acme/paws-stuck";

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = probe;
  await probe.stop(true);
  return port!;
}

/* Why: The real program with one stored plugin. `code` gets the folder in which test and plugin leave files for each other. */
export async function pluginProgram(
  cleanups: Cleanups,
  code: (folder: string) => string,
  about: { kind: string; events?: readonly string[]; settings?: PluginSettingsDeclaration },
) {
  const database = await pgliteServer();
  cleanups.push(() => database.close());
  const home = tempHome();
  const bytes = new TextEncoder().encode(code(home));
  const manifest = {
    ...{ format: 1, package: PACKAGE, version: "1.0.0", id: "stuck", label: "Stuck" },
    ...{ apiVersion: 1, needs: [], entry: "plugin.js", ...about },
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  await storePlugin(database.store, manifest, bytes);
  const done = join(home, "done");
  const said = () => (existsSync(done) ? Bun.file(done).text() : Promise.resolve(""));
  return {
    ...{ db: database.store, home, said },
    begun: (what: string) =>
      waitFor(async () => (await said()).includes(`${what} begins`), { timeoutMs: 20_000 }),
    start: () => startProgram(cleanups, { ...localEnv(home), PAWS_DATABASE_URL: database.url }),
  };
}

async function startProgram(cleanups: Cleanups, env: Record<string, string>) {
  const port = await freePort();
  const proc = Bun.spawn(
    [process.execPath, "--preload", "./test/fixtures/short-plugin-guard.ts", "src/index.ts"],
    {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...env, PAWS_PORT: String(port) },
      ...{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    },
  );
  cleanups.push(async () => {
    proc.kill("SIGKILL");
    await proc.exited;
  });
  let said = "";
  const listen = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) said += decoder.decode(chunk, { stream: true });
  };
  void Promise.all([listen(proc.stdout), listen(proc.stderr)]);
  const starts = () => said.split("paws ready · ").length - 1;
  const started = (times: number) =>
    waitFor(() => starts() >= times || proc.exitCode !== null, {
      ...{ timeoutMs: 60_000, what: `start ${times} of Paws`, observe: () => said },
    }).then(() => expect(starts(), said).toBe(times));
  await started(1);
  const open = () => openLocalPaws({ port });
  const listed = async () => {
    const paws = await open();
    const answer = await paws.request("/api/settings/plugin-packages");
    return ((await answer.json()) as { plugins: { state: string; problem: string | null }[] })
      .plugins[0]!;
  };
  const turnOn = async () => {
    const paws = await open();
    return paws.request("/api/settings/plugin-packages", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ package: PACKAGE }),
    });
  };
  return { proc, open, started, starts, listed, turnOn, said: () => said };
}
