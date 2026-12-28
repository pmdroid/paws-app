export const AGENT_LOCKFILE_LIMIT = 64 * 1024;

export type LockedPackage = Readonly<{ name: string; version: string }>;

const NAME = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function only(value: unknown, keys: readonly string[], where: string): Fields {
  if (!isObject(value)) throw new Error(`The lockfile has no ${where}`);
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra !== undefined) throw new Error(`The lockfile's ${where} has "${extra}"`);
  return value;
}

/* Why: A nested package is listed under the names of its parents, such as "a/@b/c". */
function folders(key: string): string[] {
  const names: string[] = [];
  const parts = key.split("/");
  while (parts.length) {
    const part = parts.shift()!;
    names.push(part.startsWith("@") ? `${part}/${parts.shift() ?? ""}` : part);
  }
  return names;
}

/* Security: Reads the text of a `bun.lock` and refuses everything but npm packages with an exact version and a sha512. The key of a package is its folder in `node_modules`. The error names the package. */
export function readAgentLockfile(text: string): ReadonlyMap<string, LockedPackage> {
  if (new TextEncoder().encode(text).length > AGENT_LOCKFILE_LIMIT)
    throw new Error("The lockfile is larger than 64 KB");
  let parsed: unknown;
  try {
    parsed = Bun.JSONC.parse(text);
  } catch (error) {
    throw new Error("The lockfile isn't a bun.lock", { cause: error });
  }
  const lock = only(
    parsed,
    ["lockfileVersion", "configVersion", "workspaces", "packages"],
    "content",
  );
  const root = only(lock.workspaces, [""], "workspaces")[""];
  const wanted = only(root, ["name", "dependencies", "optionalDependencies"], "package");
  const packages = new Map<string, LockedPackage>();
  if (!isObject(lock.packages)) throw new Error("The lockfile has no packages");
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!folders(key).every((name) => NAME.test(name)))
      throw new Error(`The lockfile has an invalid package name "${key}"`);
    const [spec, registry, about, integrity, ...more] = Array.isArray(entry)
      ? (entry as unknown[])
      : [];
    const at = typeof spec === "string" ? spec.lastIndexOf("@") : -1;
    const name = at > 0 ? String(spec).slice(0, at) : "";
    const version = String(spec).slice(at + 1);
    if (!NAME.test(name) || !VERSION.test(version))
      throw new Error(`The lockfile has no exact npm version for ${key}`);
    if (typeof integrity !== "string" || !SHA512.test(integrity))
      throw new Error(`The lockfile has no sha512 for ${key}`);
    if (registry !== "" || !isObject(about) || more.length)
      throw new Error(`The lockfile takes ${key} from another place than npm`);
    packages.set(key, { name, version });
  }
  for (const list of [wanted.dependencies ?? {}, wanted.optionalDependencies ?? {}]) {
    if (!isObject(list)) throw new Error("The lockfile has invalid dependencies");
    const missing = Object.keys(list).find((name) => !packages.has(name));
    if (missing !== undefined) throw new Error(`The lockfile doesn't contain ${missing}`);
  }
  return packages;
}

/* Why: A plugin takes its agent's version from the lockfile, so an update changes only that file. */
export function lockedVersion(lockfile: string, name: string): string {
  const found = readAgentLockfile(lockfile).get(name);
  if (!found) throw new Error(`The lockfile doesn't contain ${name}`);
  return found.version;
}
