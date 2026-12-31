import Ajv2020 from "ajv/dist/2020";
import {
  dropConvertedPluginRowsSteps,
  lockPluginRowsSteps,
  newestPluginPackageSteps,
  saveConvertedPluginRowsSteps,
  switchPluginRowsSteps,
  unconvertedPluginRowsSteps,
  type Db,
  type Q,
} from "../db";
import { PluginProcessEnded, type Collection, type JsonValue } from "../plugins";
import { canonicalJson } from "../runner-protocol";
import { PluginPackageError, sha256 } from "./manifest";
import { within } from "./within";

const MAX_ROW_BYTES = 64 * 1024;
const CONVERT_AT_ONCE = 500;
const CONVERT_MS = 10_000;
/* Why: Postgres can't keep a null character or half a character in JSON. */
const NOT_STORABLE = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/;

const checks = new WeakMap<Collection, (value: unknown) => boolean>();
function checkOf(of: Collection) {
  let check = checks.get(of);
  if (!check) checks.set(of, (check = new Ajv2020({ strict: false }).compile<unknown>(of.schema)));
  return check;
}

export const rowHash = (value: unknown) => sha256(Buffer.from(canonicalJson(value)));

/* Security: A plugin's code isn't trusted to keep its own rules, so every value passes here before it is saved. */
export function checkRow(
  of: Collection,
  value: unknown,
):
  | Readonly<{ value: object; hash: string }>
  | Readonly<{ kind: "invalid" | "too_large"; reason: string }> {
  const text = canonicalJson(value) ?? "null";
  if (Buffer.byteLength(text) > MAX_ROW_BYTES)
    return { kind: "too_large", reason: "A row can hold 64 KiB at most." };
  const saved: unknown = JSON.parse(text);
  if (NOT_STORABLE.test(text) || !checkOf(of)(saved))
    return { kind: "invalid", reason: `The value doesn't fit the rows of "${of.name}".` };
  return { value: saved as object, hash: rowHash(saved) };
}

/* Why: A collection without `convert` takes over the rows that already fit. */
async function convertedValue(
  of: Collection,
  value: unknown,
  from: number,
  convertMs: number,
): Promise<object | null> {
  const late = "The plugin took too long to convert its data.";
  try {
    // Why: The plugin's own process converts the row, so its answer comes later or never.
    const answer = Promise.resolve(of.convert ? of.convert(value as JsonValue, from) : value);
    const checked = checkRow(of, await within(answer, convertMs, late));
    return "value" in checked ? checked.value : null;
  } catch (error) {
    if (error instanceof PluginProcessEnded || error instanceof PluginPackageError)
      throw new PluginPackageError(error.message);
    // Security: The plugin's own words can quote the row, so only the number of rows is reported.
    return null;
  }
}

/* Invariant: All rows get the new version's shape at once or none does. Each step holds the lock of the rows and
 * checks that this build is still the newest one. So an older version can't write in between, and two Paws
 * processes, or a second try after a crash, share the work. The plugin converts without the lock, and only rows
 * that are still the same afterwards are saved. */
export async function convertRows(
  store: Db,
  {
    package: name,
    pluginId: plugin,
    sha256: build,
  }: Record<"package" | "pluginId" | "sha256", string>,
  collections: readonly Collection[],
  convertMs = CONVERT_MS,
): Promise<void> {
  const locked = function* (q: Q) {
    yield* lockPluginRowsSteps(q, name);
    if ((yield* newestPluginPackageSteps(q, name))?.sha256 !== build)
      throw new PluginPackageError("The plugin was updated again or removed.");
  };
  const batch = (of: Collection, after: number) =>
    function* (q: Q) {
      const { name: collection, version } = of;
      return yield* unconvertedPluginRowsSteps(q, {
        ...{ package: name, plugin, collection, version, after, limit: CONVERT_AT_ONCE },
      });
    };
  const step = async (of: Collection, after: number) => {
    const rows = await store.run(batch(of, after));
    if (rows.some((row) => row.version > of.version))
      throw new PluginPackageError(
        `A newer version of this plugin saved the rows in "${of.name}". Install that version again.`,
      );
    const converted = new Map<string, object>();
    const key = (row: (typeof rows)[number]) => canonicalJson(row) ?? "";
    for (const row of rows) {
      const next = await convertedValue(of, row.value, row.version, convertMs);
      if (next) converted.set(key(row), next);
    }
    await store.transaction(function* (q) {
      yield* locked(q);
      const done = (yield* batch(of, after)(q)).flatMap((row) => {
        const value = converted.get(key(row));
        return value ? [{ id: row.id, value }] : [];
      });
      yield* saveConvertedPluginRowsSteps(q, done, of.version);
    });
    return { last: rows.at(-1)?.id, failed: rows.length - converted.size };
  };
  const problems: string[] = [];
  for (const of of collections) {
    let failed = 0;
    let after: number | undefined = 0;
    while (after !== undefined) {
      const { last, failed: more }: { last: number | undefined; failed: number } = await step(
        of,
        after,
      );
      failed += more;
      after = last;
    }
    if (failed)
      problems.push(
        `${failed} ${failed === 1 ? "row" : "rows"} in "${of.name}" can't be converted to version ${of.version}.`,
      );
  }
  await store.transaction(function* (q) {
    yield* locked(q);
    if (problems.length) {
      yield* dropConvertedPluginRowsSteps(q, name);
      return;
    }
    for (const { name: collection, version } of collections) {
      const of = { package: name, plugin, collection };
      const [left] = yield* unconvertedPluginRowsSteps(q, { ...of, version, after: 0, limit: 1 });
      if (left)
        throw new PluginPackageError("Its data changed while Paws converted it. Try again.");
      yield* switchPluginRowsSteps(q, of, version);
    }
  });
  if (problems.length)
    throw new PluginPackageError(
      `${problems.join(" ")} This version didn't start, and no row was changed.`,
    );
}
