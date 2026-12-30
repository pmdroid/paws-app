import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";

const root = import.meta.dir;
const dist = join(root, "dist");
await rm(dist, { recursive: true, force: true });
await mkdir(join(dist, "assets"), { recursive: true });

const built = await Bun.build({
  entrypoints: [join(root, "src/client/main.ts"), join(root, "src/client/transcript.tsx")],
  outdir: join(dist, "assets"),
  naming: "[name]-[hash].[ext]",
  minify: true,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  target: "browser",
  format: "esm",
  splitting: true,
});

if (!built.success) {
  for (const log of built.logs) console.error(log);
  process.exit(1);
}

const entryName = (name: string) =>
  built.outputs
    .filter((output) => output.kind === "entry-point" && output.path.endsWith(".js"))
    .map((output) => output.path.split(/[/\\]/).pop()!)
    .find((file) => file.startsWith(`${name}-`));
const jsName = entryName("main");
const transcriptJsName = entryName("transcript");
if (!jsName || !transcriptJsName) {
  console.error("Client bundle did not emit JavaScript");
  process.exit(1);
}

const cssPath = join(dist, "assets", "theme.css");
const tailwind = Bun.spawn(
  [
    process.execPath,
    "run",
    "tailwindcss",
    "-i",
    join(root, "src/client/theme.css"),
    "-o",
    cssPath,
    "--minify",
  ],
  { cwd: join(root, "../.."), stdout: "inherit", stderr: "inherit" },
);
if ((await tailwind.exited) !== 0) process.exit(1);
const fonts = ["bricolage.woff2", "dm-mono.woff2", "inter.woff2", "geist-mono.woff2"];
let css = await Bun.file(cssPath).text();
for (const font of fonts) css = css.replaceAll(`../fonts/${font}`, `./${font}`);
await rm(cssPath);
const cssName = `app-${Bun.hash(css).toString(16)}.css`;
await Bun.write(join(dist, "assets", cssName), css);
for (const font of [...fonts, "inter-OFL.txt", "geist-mono-OFL.txt"]) {
  await copyFile(join(root, "../../landing/public/fonts", font), join(dist, "assets", font));
}

for (const [page, script] of [
  ["index.html", jsName],
  ["transcript.html", transcriptJsName],
] as const) {
  const html = (await Bun.file(join(root, "src/client", page)).text())
    .replaceAll("__CSS__", `assets/${cssName}`)
    .replaceAll("__JS__", `assets/${script}`);
  await Bun.write(join(dist, page), html);
}

const assets = join(dist, "assets");
await copyFile(join(root, "src/client/onboarding.svg"), join(assets, "onboarding.svg"));
for (const name of await readdir(assets)) {
  if (!/\.(?:js|css|json|svg|txt)$/.test(name)) continue;
  const path = join(assets, name);
  const bytes = await Bun.file(path).bytes();
  await Promise.all([
    Bun.write(`${path}.gz`, Bun.gzipSync(bytes, { level: 9 })),
    Bun.write(`${path}.br`, brotliCompressSync(bytes)),
  ]);
}

console.log(`Built dashboard → ${dist}`);
