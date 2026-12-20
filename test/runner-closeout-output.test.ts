import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/acp";
import { ulid } from "../src/core";
import { openExecutionJournal } from "../src/runner-journal";
import { CLOSEOUT_LIVE_OUTPUT_MAX_BYTES, RunnerEventSchema } from "../src/runner-protocol";
import { executeRunnerCommand } from "../src/runner-worker";

class CheckProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
}

test("the checks command journals growing output at two-second intervals", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-checks-output-"));
  const source = join(root, "source");
  const outputDirectory = join(root, "output");
  const repositoryBundle = join(root, "repo.bundle");
  const loud = Promise.withResolvers<CheckProcess>();
  const quiet = Promise.withResolvers<CheckProcess>();
  const processes = new Set<CheckProcess>();
  const checks = new Map([
    ["fake-loud", loud],
    ["fake-quiet", quiet],
  ]);
  let now: number | undefined;
  const realSpawn = childProcess.spawn;
  const spawn = spyOn(childProcess, "spawn").mockImplementation(
    new Proxy(realSpawn, {
      apply(target, receiver, args) {
        const check = checks.get(args[0]);
        if (!check) return Reflect.apply(target, receiver, args);
        now = check === loud ? 0 : 40_000;
        const child = new CheckProcess();
        processes.add(child);
        child.once("close", () => {
          now = undefined;
          processes.delete(child);
        });
        check.resolve(child);
        return child;
      },
    }),
  );
  const realNow = performance.now.bind(performance);
  const clock = spyOn(performance, "now").mockImplementation(() => now ?? realNow());
  const callbacks = new Map<ReturnType<typeof setInterval>, () => void>();
  const realInterval = setInterval;
  const realClear = clearInterval;
  const interval = spyOn(globalThis, "setInterval").mockImplementation(
    Object.assign((callback: () => void, delay: number) => {
      expect(delay).toBe(2_000);
      const handle = realInterval(callback, 3_600_000);
      callbacks.set(handle, callback);
      return handle;
    }, realInterval),
  );
  const clear = spyOn(globalThis, "clearInterval").mockImplementation((handle) => {
    if (handle) callbacks.delete(handle as ReturnType<typeof setInterval>);
    realClear(handle as number | undefined);
  });
  const tick = (seconds: number) => {
    now = seconds * 1_000;
    for (const callback of callbacks.values()) callback();
  };
  const journal = openExecutionJournal(root);
  let executionId: string;
  const progress = async () => {
    const records = readFileSync(join(outputDirectory, "events.jsonl"));
    expect(records.length).toBeLessThan(262_144);
    await journal.ingest(executionId, records, () =>
      readFileSync(join(outputDirectory, "closeout-output.json")),
    );
    return journal
      .pending(executionId)
      .flatMap(({ event }) => (event.type === "closeout" ? [event.progress] : []));
  };
  const output = async () => (await progress()).filter((event) => event.type === "output");
  const stop = new AbortController();
  let run: ReturnType<typeof executeRunnerCommand> | undefined;
  try {
    for (const dir of [source, outputDirectory, join(root, "home"), join(root, "work")])
      mkdirSync(dir);
    mkdirSync(join(source, ".agents"));
    writeFileSync(
      join(source, ".agents/closeout.yaml"),
      [
        'specVersion: "0.1"',
        "items:",
        ...[...checks.keys()].map(
          (id) =>
            `  - { id: ${id}, kind: command, gate: beforePR, exec: [${id}], timeoutSeconds: 120 }`,
        ),
      ].join("\n"),
    );
    const invoke = (args: string[]) => git(["-C", source, ...args]);
    await invoke(["init", "-b", "main"]);
    await invoke(["config", "user.name", "Test"]);
    await invoke(["config", "user.email", "test@example.com"]);
    await invoke(["add", "."]);
    await invoke(["commit", "-m", "init"]);
    const mainSha = (await invoke(["rev-parse", "HEAD"])).trim();
    writeFileSync(join(source, "candidate.txt"), "candidate\n");
    await invoke(["add", "."]);
    await invoke(["commit", "-m", "candidate"]);
    const head = (await invoke(["rev-parse", "HEAD"])).trim();
    await invoke(["bundle", "create", repositoryBundle, "--all"]);
    const issuedAt = Date.now();
    const input = {
      job: {
        executionId: ulid(),
        command: {
          type: "checks",
          id: "cmd",
          runnerId: "runner",
          workspaceId: "workspace",
          runId: "run",
          itemId: "item",
          generation: 1,
          issuedAt,
          expiresAt: issuedAt + 60_000,
          repository: {
            owner: "acme",
            repo: "repo",
            remoteUrl: "https://github.com/acme/repo.git",
            baseSha: head,
            mainSha,
          },
          closeoutRulesFirst: true,
          rulecheckMode: "shadow",
        },
      },
      repositoryBundle,
      outputDirectory,
      workRoot: join(root, "work"),
      home: join(root, "home"),
      resultsGid: process.getgid!(),
      signal: stop.signal,
    } satisfies Parameters<typeof executeRunnerCommand>[0];
    executionId = journal.admit(input.job.command, issuedAt)!.id;
    run = executeRunnerCommand(input);
    const first = await Promise.race([
      loud.promise,
      run.then(() => {
        throw new Error("Checks finished before spawning");
      }),
    ]);
    const lines = Array.from({ length: 25 }, (_, i) => `line ${i}\n`);
    const stdout = lines.join("");
    const tokenBody = "q".repeat(36);
    first.stdout.emit("data", Buffer.from(stdout));
    first.stderr.emit("data", Buffer.from("ghp_"));
    first.stderr.emit("data", Buffer.from(tokenBody + "\n"));
    now = 1_000;
    expect(await output()).toHaveLength(0);
    tick(2);
    const firstBytes = Buffer.byteLength(stdout) + 4 + tokenBody.length + 1;
    expect(await output()).toMatchObject([
      {
        head,
        id: "fake-loud",
        tail: stdout + "[redacted]\n",
        bytes: firstBytes,
        elapsedMs: 2_000,
      },
    ]);
    expect(
      RunnerEventSchema.safeParse({
        type: "closeout",
        progress: { ...(await output())[0], type: "unknown" },
      }).success,
    ).toBe(false);
    const longLine = "é".repeat(CLOSEOUT_LIVE_OUTPUT_MAX_BYTES / 2);
    first.stdout.emit("data", Buffer.from(longLine));
    now = 3_000;
    expect(await output()).toHaveLength(1);
    tick(4);
    const latest = (await output()).at(-1);
    expect(latest?.tail === longLine).toBe(true);
    expect(
      RunnerEventSchema.safeParse({
        type: "closeout",
        progress: { ...latest, tail: longLine + "x" },
      }).success,
    ).toBe(false);
    expect(latest).toMatchObject({
      bytes: firstBytes + CLOSEOUT_LIVE_OUTPUT_MAX_BYTES,
      elapsedMs: 4_000,
    });
    tick(40);
    first.stderr.emit("data", Buffer.from("last line\n"));
    first.emit("close", 0);
    const second = await quiet.promise;
    expect(callbacks.size).toBe(1);
    tick(55);
    second.emit("close", 0);
    expect((await run).run.stopReason).toBe("end_turn");
    expect(callbacks.size).toBe(0);
    tick(85);
    expect(
      (await progress()).filter(({ type }) => type !== "report").map(({ type }) => type),
    ).toEqual(["started", "output", "output", "finished", "started", "finished"]);
  } finally {
    stop.abort();
    for (const child of processes) child.emit("close", 1);
    await run;
    for (const handle of callbacks.keys()) realClear(handle);
    clear.mockRestore();
    interval.mockRestore();
    clock.mockRestore();
    spawn.mockRestore();
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});
