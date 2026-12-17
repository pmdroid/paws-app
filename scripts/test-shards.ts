import { join } from "node:path";
import { median, mergeTimings } from "./test-timings";

export const TEST_FILE = /[._](test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
const BALANCE_FLAG = "--balance-shard=";

export function assignShards(
  files: string[],
  durations: ReadonlyMap<string, number>,
  count: number,
) {
  const estimate = median(durations.values());
  const ordered = [...new Set(files)]
    .sort()
    .map((file) => ({ file, duration: durations.get(file) ?? estimate }))
    .sort((a, b) => b.duration - a.duration);
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], total: 0 }));
  for (const { file, duration } of ordered) {
    const shard = shards.reduce((least, next) => (next.total < least.total ? next : least));
    shard.files.push(file);
    shard.total += duration;
  }
  return shards.map((shard) => shard.files);
}

export async function shardArgs(
  args: string[],
  root = process.cwd(),
  timingPath = join(root, "scripts/test-timings/main.json"),
): Promise<string[] | null> {
  const flag = args.find((arg) => arg.startsWith(BALANCE_FLAG));
  if (!flag) return args;
  const spec = flag.slice(BALANCE_FLAG.length);
  const [index, count] = spec.split("/").map(Number);
  if (!/^[1-9]\d*\/[1-9]\d*$/.test(spec) || !index || !count || index > count) {
    throw new Error(`Invalid test shard ${spec}`);
  }
  const fallback = args.map((arg) => (arg === flag ? `--shard=${spec}` : arg));
  let durations: Map<string, number>;
  try {
    durations = new Map(Object.entries((await mergeTimings([timingPath])).files));
    if (durations.size === 0) throw new Error("No file timings");
  } catch (error) {
    console.warn(
      `test watchdog: cannot use ${timingPath}; using previous shard assignment (${error})`,
    );
    return fallback;
  }
  const paths = args.filter((arg) => !arg.startsWith("-"));
  if (paths.some((path) => !path.startsWith("./"))) return fallback;
  const scopes = paths.map((path) => path.slice(2));
  const files = [...new Bun.Glob("**/*").scanSync({ cwd: root, onlyFiles: true })].filter(
    (file) =>
      TEST_FILE.test(file) &&
      !file.split("/").includes("node_modules") &&
      (scopes.length === 0 ||
        scopes.some((scope) => scope === file || (scope.endsWith("/") && file.startsWith(scope)))),
  );
  if (files.length === 0) return fallback;
  const selected = assignShards(files, durations, count)[index - 1]!;
  console.log(
    `test watchdog: balanced shard ${spec} contains ${selected.length}/${files.length} files`,
  );
  if (selected.length === 0) return null;
  const output = args.find((arg) => arg.startsWith("--timings="));
  const options = args.filter(
    (arg) => arg.startsWith("-") && arg !== flag && !arg.startsWith("--timings="),
  );
  return [
    ...options,
    "--shard=1/1",
    ...(output ? [output] : []),
    `--timings=${timingPath}`,
    ...selected.map((file) => `./${file}`),
  ];
}
