import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { PluginPackageError } from "./manifest";

export const PLUGIN_LICENSES = "THIRD-PARTY-LICENSES.txt";

const Library = z.object({
  name: z.string().optional(),
  version: z.string().optional(),
  license: z.unknown().optional(),
});
const LIBRARY = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/;
/* Why: The package that authors write plugins with holds only code of Paws itself. */
const OWN = /[\\/]node_modules[\\/]@pmdroid[\\/]paws-plugin$/;
const LICENSE_FILE = /^(licen[cs]e|notice|copying)([.-]|$)/i;

const comments = (code: string) =>
  (code.match(/\/\*[\s\S]*?\*\//g) ?? [])
    .filter((comment) => /copyright|licen[cs]e/i.test(comment))
    .map((comment) => comment.replace(/^[ \t]+/gm, " "));

/* Why: Code that a library took from elsewhere keeps its own license beside it or in its first lines. */
function foldersOf(library: string, file: string) {
  const parts = relative(library, dirname(file)).split(sep).filter(Boolean);
  return [library, ...parts.map((_, at) => join(library, ...parts.slice(0, at + 1)))];
}

async function describe(library: string, files: readonly string[]) {
  const { name, version, license } = Library.parse(
    JSON.parse(await readFile(join(library, "package.json"), "utf8")),
  );
  const label = [name ?? basename(library), version].filter(Boolean).join(" ");
  const folders = [...new Set(files.flatMap((file) => foldersOf(library, file)))].sort();
  const texts: string[] = [];
  for (const folder of folders)
    for (const file of (await readdir(folder, { withFileTypes: true }))
      .filter((entry) => !entry.isDirectory() && LICENSE_FILE.test(entry.name))
      .map((entry) => entry.name)
      .sort())
      if (!/\.(js|cjs|mjs|ts|json)$/i.test(file))
        texts.push((await readFile(join(folder, file), "utf8")).trim());
  if (!texts.length && typeof license === "string") texts.push(`License: ${license}`);
  if (!texts.length)
    throw new PluginPackageError(`${label} has no license, so it can't be published.`);
  for (const file of [...files].sort()) texts.push(...comments(await readFile(file, "utf8")));
  return `${label}\n\n${[...new Set(texts)].join("\n\n")}\n`;
}

/* Why: Minifying drops the license comments, and most licenses ask that their text goes along with the code. */
export async function bundledLicenses(inputs: readonly string[]): Promise<string | null> {
  const libraries = new Map<string, string[]>();
  for (const file of inputs.map((input) => resolve(input))) {
    const library = LIBRARY.exec(file)?.[1];
    if (library && !OWN.test(library))
      libraries.set(library, [...(libraries.get(library) ?? []), file]);
  }
  if (!libraries.size) return null;
  const sections = await Promise.all(
    [...libraries].map(([folder, files]) => describe(folder, files)),
  );
  return `This plugin contains code from these libraries.\n\n${[...new Set(sections)]
    .sort()
    .join(`\n${"-".repeat(72)}\n\n`)}`;
}
