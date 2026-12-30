import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../src/core";
import { createRunnerRepositories } from "../src/runner-repositories";
import { sourceRepository } from "./local/source-repository";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "paws-prepare-"));
  roots.push(root);
  const source = sourceRepository(root);
  const clock = new FakeClock();
  const deadlines: Array<{ at: number; controller: AbortController }> = [];
  const fetching = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  let localDelay = 0;
  function advance(ms: number) {
    clock.advance(ms);
    for (const { at, controller } of deadlines) if (at <= clock.now()) controller.abort();
  }
  const timers = {
    timeout(ms: number) {
      const controller = new AbortController();
      deadlines.push({ at: clock.now() + ms, controller });
      if (ms === 5 * 60_000 && localDelay) {
        advance(localDelay);
        localDelay = 0;
      }
      return controller.signal;
    },
  };
  const repositories = createRunnerRepositories({
    ...timers,
    home: root,
    root: join(root, "cache"),
    readUrl: async () => "https://user:fake-secret@server/",
    async networkGit(input) {
      if (input.operation === "fetch") {
        fetching.resolve(input.signal!);
        await Promise.race([
          finish.promise,
          new Promise<never>((_, reject) =>
            input.signal!.addEventListener("abort", () => reject(input.signal!.reason), {
              once: true,
            }),
          ),
        ]);
      }
      await source.networkGit(input);
    },
  });
  const prepare = (signal?: AbortSignal) =>
    repositories.prepare(
      {
        type: "run",
        id: "command",
        runId: "run",
        itemId: "item",
        runnerId: "runner",
        workspaceId: "workspace",
        generation: 1,
        issuedAt: 1,
        expiresAt: 4_000_000,
        profile: { agent: "claude", model: null },
        prompt: "do it",
        repository: source.repository,
      },
      signal,
    );
  await prepare();
  return {
    prepare,
    advance,
    fetching: fetching.promise,
    finish,
    delayLocal: (ms: number) => {
      localDelay = ms;
    },
  };
}

test("the fetch deadline stops the command and names only git fetch and the repository", async () => {
  const f = await fixture();
  const result = f.prepare();
  const signal = await f.fetching;
  f.advance(30 * 60_000 - 1);
  expect(signal.aborted).toBe(false);
  f.advance(1);
  expect(signal.aborted).toBe(true);
  await expect(result).rejects.toThrow("git fetch for acme/widgets timed out after 30 minutes");
});

test("a slow healthy fetch can finish just before its deadline", async () => {
  const f = await fixture();
  const result = f.prepare();
  await f.fetching;
  f.advance(30 * 60_000 - 1);
  f.finish.resolve();
  expect((await result).bundle).toBeTruthy();
});

test("Stop cancels a fetch without waiting for a command deadline", async () => {
  const f = await fixture();
  const stop = new AbortController();
  const result = f.prepare(stop.signal);
  await f.fetching;
  stop.abort(new Error("Stopped by owner"));
  await expect(result).rejects.toThrow("Stopped by owner");
});

test("the local five minute limit leaves a healthy mirror intact", async () => {
  const f = await fixture();
  f.delayLocal(5 * 60_000);
  await expect(f.prepare()).rejects.toThrow(
    "git rev-parse for acme/widgets timed out after 5 minutes",
  );
  f.delayLocal(5 * 60_000 - 1);
  const retry = f.prepare();
  await f.fetching;
  f.finish.resolve();
  expect((await retry).bundle).toBeTruthy();
});
