import { waitFor } from "../wait-for";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runGitHubGit } from "../../src/github";

export async function probeGitCancellation(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const gitBin = join(root, "hanging-git");
  const compilation = Bun.spawn(
    [
      process.execPath,
      "build",
      "--compile",
      fileURLToPath(new URL("../fixtures/hanging-git.ts", import.meta.url)),
      "--outfile",
      gitBin,
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "pipe" },
  );
  const [compiled, compilationError] = await Promise.all([
    compilation.exited,
    new Response(compilation.stderr).text(),
  ]);
  assert.equal(compiled, 0, compilationError);
  const abort = new AbortController();
  const pending = runGitHubGit({
    operation: "clone",
    remoteUrl: join(root, "origin.git"),
    token: "fixture-read-token",
    cwd: root,
    dest: join(root, "mirror.git"),
    gitBin,
    signal: abort.signal,
  });
  let settled = false;
  let pids: number[] = [];
  const completion = pending
    .then(
      () => ({ rejected: false }),
      () => ({ rejected: true }),
    )
    .finally(() => {
      settled = true;
    });
  try {
    const written = () => {
      try {
        return JSON.parse(readFileSync(`${gitBin}.pids.json`, "utf8")) as number[];
      } catch {
        return undefined;
      }
    };
    await waitFor(written, { what: "Git process IDs" });
    assert(existsSync(`${gitBin}.pids.json`));
    pids = written() ?? [];
    assert.equal(pids.length, 2);
    assert(pids.every(running));
    const at = Date.now();
    abort.abort();
    await waitFor(() => settled, { timeoutMs: 3000, what: "credentialed Git exit" });
    const result = await completion;
    assert(result.rejected);
    await waitFor(() => pids.every((pid) => !running(pid)), {
      timeoutMs: 3000 - (Date.now() - at),
      what: "Git descendant exit",
    });
    assert(pids.every((pid) => !running(pid)));
    observe(
      "aborting credentialed Git stops the real command and its SIGTERM-resistant descendant",
      true,
      {
        rejected: result.rejected,
        processCount: pids.length,
        elapsedMs: Date.now() - at,
      },
    );
    const rejected = AbortSignal.abort();
    await assert.rejects(
      runGitHubGit({
        operation: "clone",
        remoteUrl: join(root, "origin.git"),
        token: "fixture-read-token",
        cwd: root,
        dest: join(root, "second.git"),
        gitBin,
        signal: rejected,
      }),
    );
    assert.deepEqual(JSON.parse(readFileSync(`${gitBin}.pids.json`, "utf8")), pids);
    observe(
      "an already expired Git operation fails before spawning or creating credentials",
      true,
      { preAbortedRejected: true, processIdsUnchanged: true },
    );
  } finally {
    abort.abort();
    if (!settled) {
      for (const pid of pids.reverse()) killFixtureProcess(pid, gitBin);
    }
    await completion;
  }
}

function running(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

function killFixtureProcess(pid: number, binary: string) {
  try {
    if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(binary)) process.kill(pid, "SIGKILL");
  } catch (error) {
    if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}
