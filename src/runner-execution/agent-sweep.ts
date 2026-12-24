import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { RUNNER_AGENT_ENV_ROOT, runnerSystemctl } from "./agent-unit";
import { AGENT_DOCKER_SOCKET } from "./supervisor";

export const RUNNER_WORK_ROOT = "/var/lib/paws-agent/work";
export const RUN_FOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const EXECUTION_FOLDER = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export const AGENT_CACHES = ["go-build", "golangci-lint"];
const CACHE_IDLE_MS = 24 * 3_600_000;
const CACHE_TRIM_LIMIT = 100_000;
const requestPath = (name: string) => join(RUNNER_AGENT_ENV_ROOT, `sweep-${name}`);
const fdPath = (fd: number) => `/proc/self/fd/${fd}`;
const validName = (name: string) => RUN_FOLDER.test(name) || EXECUTION_FOLDER.test(name);
const sweepName = (name: string) =>
  name === "docker" || AGENT_CACHES.includes(name) || validName(name);

export function trimAgentCache(home: string, cache: string, now: number) {
  const counts = { bytes: 0, files: 0, failures: 0 };
  const top = fs.lstatSync(join(home, ".cache", cache), { throwIfNoEntry: false });
  if (!AGENT_CACHES.includes(cache) || !top?.isDirectory()) return counts;
  let seen = 0;
  const visit = (dir: string): boolean => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      counts.failures++;
      return false;
    }
    let kept = 0;
    for (const name of names) {
      if (++seen > CACHE_TRIM_LIMIT) return false;
      const path = join(dir, name);
      const info = fs.lstatSync(path, { throwIfNoEntry: false });
      if (!info) continue;
      const old = info.isFile() && info.mtimeMs < now - CACHE_IDLE_MS;
      if (!old && !(info.isDirectory() && info.dev === top.dev && visit(path))) {
        kept++;
        continue;
      }
      try {
        if (old) fs.unlinkSync(path);
        else fs.rmdirSync(path);
      } catch {
        counts.failures++;
        kept++;
        continue;
      }
      if (!old) continue;
      counts.files++;
      counts.bytes += info.nlink > 1 ? 0 : info.blocks * 512;
    }
    return kept === 0;
  };
  visit(join(home, ".cache", cache));
  return counts;
}
export function* removeSweepRoot(
  root: string,
  name: string,
  mode: number,
): Generator<number, void> {
  if (!validName(name) || fs.realpathSync(root) !== root)
    throw new Error("Invalid sweep work directory");
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  const parent = fs.openSync(root, flags);
  const pathOnly = 0o10000000; // Why: Linux O_PATH can open a directory before its mode is repaired.
  const dev = fs.fstatSync(parent).dev;
  function* remove(path: string, top = false): Generator<number, void> {
    const info = fs.lstatSync(path);
    if (info.dev !== dev) throw new Error("Sweep cannot cross filesystems");
    if (top && !info.isDirectory()) throw new Error("Sweep root must be a directory");
    if (!info.isDirectory()) {
      fs.unlinkSync(path);
    } else {
      const fd = fs.openSync(path, pathOnly | flags);
      try {
        const opened = fs.fstatSync(fd);
        if (opened.dev !== dev || opened.ino !== info.ino)
          throw new Error("Sweep directory changed");
        if (opened.uid === process.getuid?.()) fs.chmodSync(fdPath(fd), mode);
        for (const child of fs.readdirSync(fdPath(fd))) yield* remove(join(fdPath(fd), child));
      } finally {
        fs.closeSync(fd);
      }
      fs.rmdirSync(path);
    }
    yield info.size;
  }
  try {
    yield* remove(join(fdPath(parent), name), true);
  } finally {
    fs.closeSync(parent);
  }
}

export async function startAgentSweep(name: string) {
  if (!sweepName(name)) throw new Error("Invalid sweep work root name");
  const request = requestPath(name);
  fs.writeFileSync(request, "", { mode: 0o660 });
  try {
    const { code, output } = await runnerSystemctl(
      ["start", `paws-agent-sweep@${name}.service`],
      305_000,
    );
    if (code !== 0) throw new Error(output.trim().slice(0, 300) || "Agent sweep unit failed");
    const result = /^(\d+) (\d+)(?: (\d+))?\n$/.exec(fs.readFileSync(request, "utf8"));
    if (!result) throw new Error("Invalid agent sweep result");
    return { bytes: Number(result[1]), failures: Number(result[2]), files: Number(result[3] ?? 0) };
  } finally {
    fs.unlinkSync(request);
  }
}

export function pruneAgentDocker(
  run: (argv: string[]) => { status: number | null; stdout: string },
) {
  let bytes = 0;
  let failures = 0;
  for (const target of ["builder", "image"]) {
    const argv = ["/usr/bin/docker", "--host", `unix://${AGENT_DOCKER_SOCKET}`, target];
    const result = run(argv.concat("prune", "-af", "--filter", "until=24h"));
    const reclaimed = /^(?:Total reclaimed space|Total):\s*([\d.]+)\s*([kKMGTPE]?B)/m.exec(
      result.stdout,
    );
    if (reclaimed) {
      const power = ["B", "KB", "MB", "GB", "TB", "PB", "EB"].indexOf(reclaimed[2]!.toUpperCase());
      bytes += Math.round(Number(reclaimed[1]) * 1000 ** power);
    }
    if (result.status !== 0) failures++;
  }
  return { bytes, failures };
}

export function runAgentSweep(name: string) {
  if (!sweepName(name)) throw new Error("Invalid sweep work root name");
  const fd = fs.openSync(requestPath(name), fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("Invalid agent sweep request");
    let bytes = 0;
    let failures = 0;
    let files = 0;
    if (AGENT_CACHES.includes(name)) {
      ({ bytes, failures, files } = trimAgentCache(dirname(RUNNER_WORK_ROOT), name, Date.now()));
    } else if (name === "docker") {
      ({ bytes, failures } = pruneAgentDocker((argv) => {
        const result = Bun.spawnSync(argv, { stdout: "pipe", stderr: "inherit", timeout: 140_000 });
        return { status: result.exitCode, stdout: result.stdout.toString() };
      }));
    } else {
      for (const size of removeSweepRoot(RUNNER_WORK_ROOT, name, 0o770)) bytes += size;
    }
    fs.writeFileSync(fd, `${bytes} ${failures} ${files}\n`);
  } finally {
    fs.closeSync(fd);
  }
}
