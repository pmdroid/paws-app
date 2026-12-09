import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { journalCaught } from "../journal";
import { missingRunFileObject, S3_OBJECT_PREFIXES, type RunFileObjects } from "../run-files";
import { withTarModes } from "../runner-protocol";

export type SkillFile = Uint8Array & { executable?: true };

/** Skill files keyed by their path inside the skill folder, `/`-separated. */
export type SkillFiles = Map<string, SkillFile>;

export function skillFile(bytes: Uint8Array, mode: number): SkillFile {
  return mode & 0o111 ? Object.assign(bytes, { executable: true as const }) : bytes;
}

export type SkillBundle = { path: string; sha256: string; sizeBytes: number };
type BundleId = { name: string; version: string };
type Durable = { objects: RunFileObjects; workspaceId: string };

/** Bundles over this are refused, and so are sources whose files add up to more. */
export const SKILL_BUNDLE_LIMIT = 50 * 1024 * 1024;

export const SKILL_FILE_LIMIT = 1000;

export const SKILL_BUNDLE_FILE = "skill.tar.gz";

/** A refused source or request. The message is safe to show the person who added the skill. */
export class SkillError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function validSkillName(name: string): boolean {
  return NAME.test(name) && !name.includes("..");
}

/** A relative path that stays inside the skill folder, or null. */
export function skillPath(path: string): string | null {
  const parts = path.replaceAll("\\", "/").split("/");
  if (parts[0] === "" && parts.length > 1) return null;
  const kept = parts.filter((part) => part !== "" && part !== ".");
  if (kept.length === 0 || kept.some((part) => part === ".." || part.includes("\0"))) return null;
  return kept.join("/");
}

/** Keep the files under `subfolder`, re-rooted there. Paths that escape are dropped. */
export function skillSubfolder(files: SkillFiles, subfolder: string | undefined): SkillFiles {
  const prefix = subfolder === undefined ? "" : skillPath(subfolder);
  if (prefix === null) throw new SkillError("The subfolder must be a relative path.");
  const kept: SkillFiles = new Map();
  for (const [path, bytes] of files) {
    const safe = skillPath(path);
    if (safe === null) continue;
    if (prefix === "") kept.set(safe, bytes);
    else if (safe.startsWith(`${prefix}/`)) kept.set(safe.slice(prefix.length + 1), bytes);
  }
  return kept;
}

/** Read a checked-out folder, skipping `.git` and anything that is not a regular file. */
export function readSkillFolder(
  root: string,
  limit = SKILL_BUNDLE_LIMIT,
  subfolder = "",
): SkillFiles {
  const files: SkillFiles = new Map();
  let size = 0;
  const under = (path: string) => subfolder === "" || path.startsWith(`${subfolder}/`);
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir).sort()) {
      if (entry === ".git") continue;
      const full = join(dir, entry);
      const path = `${prefix}${entry}`;
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        if (under(path) || subfolder.startsWith(`${path}/`) || subfolder === path)
          walk(full, `${path}/`);
      } else if (stat.isFile() && under(path)) {
        size += stat.size;
        if (size > limit) throw tooLarge(limit);
        files.set(path, skillFile(readFileSync(full), stat.mode));
      }
    }
  };
  walk(root, "");
  return files;
}

/** The `name:` in SKILL.md front matter, when it is a usable skill name. */
export function skillManifestName(files: SkillFiles): string | null {
  const name = frontMatter(files)
    .map((line) => /^name:\s*["']?([^"'#]+?)["']?\s*$/.exec(line)?.[1])
    .find((value) => value !== undefined);
  return name !== undefined && validSkillName(name) ? name : null;
}

export function skillDescription(files: SkillFiles): string {
  const lines = frontMatter(files);
  const at = lines.findIndex((line) => line.startsWith("description:"));
  if (at === -1) return "";
  const value = lines[at]!.slice("description:".length).trim();
  if (!/^[>|][-+]?$/.test(value)) return value.replace(/^(["'])(.*)\1$/, "$2");
  const block = lines.slice(at + 1);
  const end = block.findIndex((line) => !/^\s/.test(line));
  return block
    .slice(0, end === -1 ? undefined : end)
    .map((line) => line.trim())
    .join(" ")
    .trim();
}

function frontMatter(files: SkillFiles): string[] {
  const manifest = files.get("SKILL.md");
  if (manifest === undefined) return [];
  const text = new TextDecoder().decode(manifest.subarray(0, 64 * 1024));
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]?.split(/\r?\n/) ?? [];
}

/** A content checksum that does not depend on file order or tar metadata. Uploads pin to it. */
export function skillContentHash(files: SkillFiles): string {
  const hash = createHash("sha256");
  for (const path of [...files.keys()].sort()) {
    const bytes = files.get(path)!;
    hash.update(`${path}\0${bytes.byteLength}\0`);
    hash.update(bytes);
  }
  return hash.digest("hex");
}

/**
 * Check the files and write `<root>/<name>/<version>/skill.tar.gz`. A skill needs `SKILL.md`
 * at its top level, and neither its files nor the bundle may exceed `limit`.
 */
export async function writeSkillBundle(
  files: SkillFiles,
  options: BundleId & { root: string; limit?: number; durable?: Durable },
): Promise<SkillBundle> {
  const limit = options.limit ?? SKILL_BUNDLE_LIMIT;
  if (!files.has("SKILL.md"))
    throw new SkillError("This source has no SKILL.md at the top of the skill folder.");
  if (files.size > SKILL_FILE_LIMIT)
    throw new SkillError(`A skill may hold at most ${SKILL_FILE_LIMIT} files.`, 413);
  let size = 0;
  for (const bytes of files.values()) size += bytes.byteLength;
  if (size > limit) throw tooLarge(limit);
  if (!validSkillName(options.name)) throw new SkillError("That skill name is not allowed.");
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(options.version))
    throw new SkillError("The resolved version is not a usable folder name.");
  const entries: Record<string, Uint8Array> = {};
  const executables = new Map<string, number>();
  for (const path of [...files.keys()].sort()) {
    entries[path] = files.get(path)!;
    if (files.get(path)!.executable) executables.set(path, 0o755);
  }
  const tar = await new Bun.Archive(entries).bytes();
  const bytes = Bun.gzipSync(withTarModes(tar, executables, options.durable !== undefined));
  if (bytes.byteLength > limit) throw tooLarge(limit);
  const path = skillBundlePath(options.root, options);
  if (options.durable)
    await options.durable.objects.write(
      skillBundleKey(options.durable.workspaceId, options),
      bytes,
    );
  await writeLocalBundle(path, bytes);
  return { path, sha256: digest(bytes), sizeBytes: bytes.byteLength };
}

export function skillBundleKey(workspaceId: string, skill: BundleId) {
  return `${S3_OBJECT_PREFIXES.skills}/${skillBundleObjectPath(workspaceId, skill)}`;
}

function skillBundleObjectPath(workspaceId: string, skill: BundleId) {
  return `${workspaceId}/${skill.name}/${skill.version}/${SKILL_BUNDLE_FILE}`;
}

export function skillBundlePath(root: string, skill: BundleId) {
  return join(root, skill.name, skill.version, SKILL_BUNDLE_FILE);
}

async function writeLocalBundle(path: string, bytes: Uint8Array) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const partial = `${path}.${randomUUID()}.partial`;
  try {
    await Bun.write(partial, bytes);
    renameSync(partial, path);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}

export function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function readStoredBundle(
  objects: RunFileObjects,
  workspaceId: string,
  skill: BundleId & { sha256: string },
) {
  const read = (key: string) =>
    objects.read(key).catch((error: unknown) => {
      if (missingRunFileObject(error)) return null;
      throw error;
    });
  let key = skillBundleKey(workspaceId, skill);
  let bytes = await read(key);
  if (bytes === null) {
    key = `skills/${skillBundleObjectPath(workspaceId, skill)}`;
    bytes = await read(key);
  }
  if (!bytes || digest(bytes) === skill.sha256) return bytes;
  journalCaught(`Skill bundle checksum mismatch: ${key}`, "skills.readStoredBundle");
  return null;
}

export async function readSkillBundle(
  root: string,
  skill: BundleId & { sha256: string; workspaceId: string },
  objects?: RunFileObjects,
) {
  const path = skillBundlePath(root, skill);
  const local = Bun.file(path);
  if (await local.exists()) {
    if (!objects) return local;
    const bytes = await local.bytes();
    if (digest(bytes) === skill.sha256) return bytes;
  }
  if (!objects) return null;
  const bytes = await readStoredBundle(objects, skill.workspaceId, skill);
  if (bytes) {
    await writeLocalBundle(path, bytes).catch((error: unknown) =>
      journalCaught(error, "skills.readSkillBundle.cache", null),
    );
  }
  return bytes && new Uint8Array(bytes);
}

export function tooLarge(limit: number): SkillError {
  return new SkillError(
    `This skill is over the ${Math.round(limit / (1024 * 1024))} MB bundle limit.`,
    413,
  );
}
