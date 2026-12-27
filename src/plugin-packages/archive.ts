import { gunzipSync, gzipSync } from "node:zlib";
import {
  MAX_PLUGIN_BYTES,
  parsePluginManifest,
  PLUGIN_MANIFEST,
  PluginPackageError,
  verifyPluginPackage,
  type PluginPackage,
} from "./manifest";

const MAX_UNPACKED_BYTES = MAX_PLUGIN_BYTES + 2 * 1024 * 1024;
const BLOCK = 512;

function unsafePath(path: string) {
  return (
    !path.startsWith("package/") ||
    path.includes("\\") ||
    path.split("/").some((part) => part === ".." || part === ".")
  );
}

/* Security: Reads a package archive in memory. Anything but plain files and folders under `package/` refuses the whole archive. */
export function unpackPluginArchive(
  archive: Uint8Array,
): ReadonlyMap<string, Uint8Array<ArrayBuffer>> {
  let tar: Uint8Array;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (error) {
    throw new PluginPackageError("The package archive is damaged or too large.", { cause: error });
  }
  const text = (from: number, length: number) =>
    new TextDecoder().decode(tar.subarray(from, from + length)).replace(/\0[\s\S]*$/, "");
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  for (let at = 0; at + BLOCK <= tar.length && tar[at] !== 0;) {
    const type = text(at + 156, 1);
    const octal = text(at + 124, 12).trim();
    const size = /^[0-7]+$/.test(octal) ? Number.parseInt(octal, 8) : Number.NaN;
    const prefix = text(at + 257, 6) === "ustar" ? text(at + 345, 155) : "";
    const path = `${prefix ? `${prefix}/` : ""}${text(at, 100)}`;
    const start = at + BLOCK;
    if (!Number.isSafeInteger(size) || start + size > tar.length)
      throw new PluginPackageError("The package archive is damaged.");
    if (type !== "0" && type !== "" && type !== "5")
      throw new PluginPackageError("The package contains a link or another special file.");
    if (unsafePath(path)) throw new PluginPackageError("The package contains an unsafe path.");
    if (type !== "5") {
      const name = path.slice("package/".length);
      if (files.has(name)) throw new PluginPackageError("The package contains a file twice.");
      files.set(name, new Uint8Array(tar.subarray(start, start + size)));
    }
    at = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  return files;
}

/* Security: Reads an archive from npm or a file. It never runs the plugin's code. */
export function readPluginArchive(archive: Uint8Array): PluginPackage {
  const files = unpackPluginArchive(archive);
  const manifest = files.get(PLUGIN_MANIFEST);
  if (!manifest) throw new PluginPackageError("This package isn't a Paws plugin.");
  const { entry } = parsePluginManifest(manifest);
  const code = files.get(entry);
  if (!code) throw new PluginPackageError(`The package has no ${entry}.`);
  return verifyPluginPackage(manifest, code);
}

function header(path: string, size: number) {
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, length: number) => `${value.toString(8).padStart(length, "0")}\0`;
  block.write(path, 0);
  block.write(octal(0o644, 7), 100);
  block.write(octal(0, 7), 108);
  block.write(octal(0, 7), 116);
  block.write(octal(size, 11), 124);
  block.write(octal(0, 11), 136);
  block.write(" ".repeat(8), 148);
  block.write("0", 156);
  block.write("ustar\u000000", 257);
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(`${octal(sum, 6)} `, 148);
  return block;
}

/* Why: npm's own format, so the same file can be installed here and published later. */
export function writePluginArchive(
  files: ReadonlyMap<string, Uint8Array>,
): Uint8Array<ArrayBuffer> {
  const blocks = [...files].flatMap(([name, bytes]) => [
    header(`package/${name}`, bytes.byteLength),
    bytes,
    Buffer.alloc((BLOCK - (bytes.byteLength % BLOCK)) % BLOCK),
  ]);
  return new Uint8Array(
    gzipSync(Buffer.concat([...blocks, Buffer.alloc(2 * BLOCK)]), { level: 9 }),
  );
}
