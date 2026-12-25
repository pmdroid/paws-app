import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

/* Why: Tests can't download anything, and a GitHub dependency would make every `bun install` depend on GitHub's rate limit. So Finear is kept as one built file. */
const checkout = process.argv[2];
if (!checkout)
  throw new Error("Usage: bun scripts/refresh-finear.ts <a Finear checkout with its packages>");
const root = resolve(checkout);
const out = join(import.meta.dir, "../test/fixtures/finear");

const git = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"]);
const commit = git.stdout.toString().trim();
if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${root} is not a Finear checkout.`);

const work = await mkdtemp(join(tmpdir(), "finear-build-"));
try {
  const entry = join(work, "finear.ts");
  await writeFile(
    entry,
    [
      ["createApplication", "src/application"],
      ["fixtureApiKeys", "src/identity/fixture"],
      ["fixtureIds", "src/workspace/fixtures"],
    ]
      .map(([name, file]) => `export { ${name} } from ${JSON.stringify(join(root, file!))};\n`)
      .join(""),
  );
  const built = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    minify: { whitespace: true, syntax: true },
    plugins: [
      {
        name: "inline-contracts",
        setup(build) {
          build.onLoad({ filter: /src\/graphql\/contract\.ts$/ }, async ({ path }) => {
            const source = await readFile(path, "utf8");
            let inlined = 0;
            const contents = await replaceAsync(
              source,
              /await Bun\.file\(new URL\("([^"]+)", import\.meta\.url\)\)\.text\(\)/g,
              async (relative) => {
                inlined++;
                return JSON.stringify(await readFile(resolve(path, "..", relative), "utf8"));
              },
            );
            if (inlined !== 2) throw new Error("Finear reads its contracts in a new way.");
            return { contents, loader: "ts" };
          });
        },
      },
    ],
  });
  const code = await built.outputs[0]!.text();
  await writeFile(join(out, "finear.js.gz"), gzipSync(code, { level: 9 }));
  await writeFile(join(out, "LICENSE"), await readFile(join(root, "LICENSE")));
  await writeFile(
    join(out, "SOURCE"),
    `A local Linear server for tests, built from https://github.com/pmdroid/finear at \`${commit}\`. Don't edit \`finear.js.gz\`. To update it, run \`bun install\` in a Finear checkout, then \`bun scripts/refresh-finear.ts <checkout>\` here.\n`,
  );
  console.log(`Finear ${commit}: ${code.length} characters`);
} finally {
  await rm(work, { recursive: true, force: true });
}

async function replaceAsync(
  text: string,
  pattern: RegExp,
  replace: (group: string) => Promise<string>,
): Promise<string> {
  const parts: string[] = [];
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    parts.push(text.slice(at, match.index), await replace(match[1]!));
    at = match.index + match[0].length;
  }
  return parts.join("") + text.slice(at);
}
