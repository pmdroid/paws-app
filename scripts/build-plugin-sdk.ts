import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PLUGIN_API_VERSION } from "../src/plugins";

const root = resolve(import.meta.dir, "..");
const output = resolve(process.argv[2] ?? join(root, "out/paws-plugin"));
const entry = join(root, "src/plugins/sdk.ts");

const TYPES = [
  "sdk",
  "api",
  "agent-api",
  "extensions",
  "connected-app",
  "vm-api",
  "network-api",
  "code-host-api",
  "repository-tracker",
  "exporter-api",
  "key-check",
  "settings",
  "usage-response",
  "issue-provider-contract",
  "session-mirror-contract",
  "vm-provider-contract",
  "code-host-contract",
];
mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(join(tmpdir(), "paws-plugin-sdk-"));
try {
  const sources = join(scratch, "src");
  mkdirSync(sources);
  for (const name of TYPES)
    cpSync(join(root, `src/plugins/${name}.ts`), join(sources, `${name}.ts`));
  cpSync(join(root, "src/core/vm-catalogue.ts"), join(sources, "vm-catalogue.ts"));
  const vmApi = join(sources, "vm-api.ts");
  writeFileSync(vmApi, readFileSync(vmApi, "utf8").replaceAll('"../core"', '"./vm-catalogue"'));
  // Why: Stage plugins use types from all over Paws and can't be written outside it yet.
  const api = join(sources, "api.ts");
  const text = readFileSync(api, "utf8");
  const stages = 'export type * from "./stage-api";\n';
  if (!text.includes(stages)) throw new Error("api.ts no longer exports the stage types.");
  const stageTools = '  tools?: readonly import("./stage-api").StageTool[];\n';
  if (!text.includes(stageTools)) throw new Error("api.ts no longer declares stage tools.");
  // Why: Only these issue source declarations and the branded error ship with the public API.
  const sourceTypes = [
    "brief",
    "issue-snapshot",
    "issue-source-rate-limit",
    "repository",
    "session-update",
    "source-events",
  ];
  for (const name of sourceTypes)
    cpSync(join(root, `src/core/${name}.ts`), join(sources, `${name}.ts`));
  writeFileSync(
    join(sources, "source-types.ts"),
    sourceTypes.map((name) => `export * from "./${name}";`).join("\n"),
  );
  writeFileSync(
    api,
    text.replace(stages, "").replace(stageTools, "").replaceAll('"../core"', '"./source-types"'),
  );
  // Why: The rest of Paws' core isn't part of the package, so the code host takes these types from a copy.
  cpSync(join(root, "src/core/repository-access.ts"), join(sources, "repository-access.ts"));
  const hosts = join(sources, "code-host-api.ts");
  const hostTypes = readFileSync(hosts, "utf8");
  if (!hostTypes.includes('from "../core";'))
    throw new Error("code-host-api.ts left the core types.");
  writeFileSync(hosts, hostTypes.replaceAll('from "../core";', 'from "./repository-access";'));
  const emitted = Bun.spawnSync(
    [
      join(root, "node_modules/.bin/tsc"),
      ...["--ignoreConfig", "--declaration", "--emitDeclarationOnly", "--strict"],
      ...["--target", "ESNext", "--module", "Preserve", "--types", "bun", "--skipLibCheck"],
      ...["--typeRoots", join(root, "node_modules/@types"), "--moduleResolution", "bundler"],
      ...["--outDir", output, join(sources, "sdk.ts")],
    ],
    { cwd: root, stdout: "inherit", stderr: "inherit" },
  );
  if (emitted.exitCode !== 0) throw new Error("The plugin types could not be written.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

const built = await Bun.build({ entrypoints: [entry], target: "node", format: "esm" });
writeFileSync(join(output, "index.js"), await built.outputs[0]!.text());
writeFileSync(
  join(output, "package.json"),
  `${JSON.stringify(
    {
      name: "@pmdroid/paws-plugin",
      version: `${PLUGIN_API_VERSION}.0.0`,
      description: "Types and contract tests for Paws plugins",
      type: "module",
      exports: { ".": { types: "./sdk.d.ts", default: "./index.js" } },
      files: ["index.js", "*.d.ts"],
    },
    null,
    2,
  )}\n`,
);
console.log(`Wrote @pmdroid/paws-plugin to ${output}`);
