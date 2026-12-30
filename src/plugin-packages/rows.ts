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
import { journalCaught } from "../journal";
import type { Collection, JsonValue } from "../plugins";
import { canonicalJson } from "../runner-protocol";
import { PluginPackageError, sha256 } from "./manifest";

const MAX_ROW_BYTES = 64 * 1024;
const CONVERT_AT_ONCE = 500;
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
function convertedValue(of: Collection, value: unknown, from: number): object | null {
  try {
    const checked = checkRow(of, of.convert ? of.convert(value as JsonValue, from) : value);
    return "value" in checked ? checked.value : null;
  } catch (error) {
    journalCaught(error, "pluginPackages.convertRow", null);
    return null;
  }
}

/* Invariant: All rows get the new version's shape at once or none does. Each step holds the lock of the rows and
 * checks that this build is still the newest one. So an older version can't write in between, and two Paws
 * processes, or a second try after a crash, share the work. */
export async function convertRows(
  store: Db,
  {
    package: name,
    pluginId: plugin,
    sha256: build,
  }: Record<"package" | "pluginId" | "sha256", string>,
  collections: readonly Collection[],
): Promise<void> {
  const locked = function* (q: Q) {
    yield* lockPluginRowsSteps(q, name);
    if ((yield* newestPluginPackageSteps(q, name))?.sha256 !== build)
      throw new PluginPackageError("The plugin was updated again or removed.");
  };
  const step = (of: Collection, after: number) =>
    store.transaction(function* (q) {
      yield* locked(q);
      const { name: collection, version } = of;
      const rows = yield* unconvertedPluginRowsSteps(q, {
        ...{ package: name, plugin, collection, version, after, limit: CONVERT_AT_ONCE },
      });
      if (rows.some((row) => row.version > version))
        throw new PluginPackageError(
          `A newer version of this plugin saved the rows in "${collection}". Install that version again.`,
        );
      const done = rows.flatMap(({ id, value, version: from }) => {
        const next = convertedValue(of, value, from);
        return next ? [{ id, value: next }] : [];
      });
      yield* saveConvertedPluginRowsSteps(q, done, version);
      return { last: rows.at(-1)?.id, failed: rows.length - done.length };
    });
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
