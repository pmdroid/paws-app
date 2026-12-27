export type Sample = Readonly<{
  scripts: number;
  styles: number;
  images: number;
  requests: number;
  files: Readonly<Record<string, number>>;
  mainContentMs: number | null;
  scriptBlockingMs: number | null;
}>;

export type Limits = Readonly<{ percent: number; bytes: number }>;

const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[2]!;

function timing(values: readonly (number | null)[]) {
  if (values.length !== 5 || values.some((value) => value === null))
    return { median: null, status: "not reliable" };
  const numbers = values as number[];
  const middle = median(numbers);
  const spread = Math.max(...numbers) - Math.min(...numbers);
  // Why: A 50% spread (with a 10ms noise floor) signals an unstable measurement, not a regression.
  return {
    median: middle,
    status: spread <= Math.max(10, middle / 2) ? "measured" : "not reliable",
  };
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function parseSample(input: unknown): Sample | null {
  if (!input || typeof input !== "object") return null;
  const value = input as Partial<Sample>;
  if (
    !finite(value.scripts) ||
    !finite(value.styles) ||
    !finite(value.images) ||
    !finite(value.requests) ||
    !value.files ||
    typeof value.files !== "object" ||
    Array.isArray(value.files) ||
    Object.entries(value.files).some(([path, bytes]) => !path.startsWith("/") || !finite(bytes)) ||
    !(value.mainContentMs === null || finite(value.mainContentMs)) ||
    !(value.scriptBlockingMs === null || finite(value.scriptBlockingMs))
  )
    return null;
  return value as Sample;
}

function summarize(samples: readonly Sample[]) {
  if (samples.length !== 5) throw new Error("Expected five measurements");
  const paths = new Set(samples.flatMap(({ files }) => Object.keys(files)));
  return {
    scripts: median(samples.map((sample) => sample.scripts)),
    styles: median(samples.map((sample) => sample.styles)),
    images: median(samples.map((sample) => sample.images)),
    requests: median(samples.map((sample) => sample.requests)),
    files: Object.fromEntries(
      [...paths].map((path) => [path, median(samples.map(({ files }) => files[path] ?? 0))]),
    ),
    mainContentMs: timing(samples.map((sample) => sample.mainContentMs)),
    scriptBlockingMs: timing(samples.map((sample) => sample.scriptBlockingMs)),
  };
}

export function comparePage(
  base: readonly Sample[] | null,
  head: readonly Sample[],
  limits: Limits,
) {
  const after = summarize(head);
  if (!base) return { before: null, after, regression: false, growth: [], bytes: 0, percent: null };
  const before = summarize(base);
  const bytes = after.scripts - before.scripts;
  const percent = before.scripts === 0 ? null : (bytes / before.scripts) * 100;
  const growth = Object.entries(after.files)
    .map(([path, size]) => ({ path, bytes: size - (before.files[path] ?? 0) }))
    .filter((file) => file.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 10);
  return {
    before,
    after,
    regression: bytes > limits.bytes && (percent === null ? bytes > 0 : percent > limits.percent),
    bytes,
    percent,
    growth,
  };
}
