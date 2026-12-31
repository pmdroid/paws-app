import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import paws from "../package.json";
import { PLUGIN_API_VERSION } from "../src/plugins";

const root = resolve(import.meta.dir, "..");
const output = resolve(process.argv[2] ?? join(root, "out/paws-plugin"));
const entry = join(root, "src/plugins/sdk.ts");

const TYPES = [
  "sdk",
  "api",
  "agent-api",
  "inference-api",
  "helper-adapter",
  "model-catalog-api",
  "option-text",
  "maker-provider",
  "extensions",
  "extension",
  "extension-api",
  "extension-parts",
  "helper",
  "start",
  "page",
  "store",
  "connected-app",
  "language-api",
  "vm-api",
  "network-api",
  "code-host-api",
  "code-host-parts",
  "repository-host",
  "merge-api",
  "repository-tracker",
  "exporter-api",
  "rulecheck-api",
  "settings",
  "settings-schema",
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
  symlinkSync(join(root, "node_modules"), join(scratch, "node_modules"));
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
  // Why: What the runner knows of an agent comes only from the plugins that ship with it.
  const runner = [
    'export type * from "./agent-runner-api";\n',
    'export { agentLimit } from "./agent-limits";\n',
  ];
  if (!runner.every((line) => text.includes(line)))
    throw new Error("api.ts no longer exports the runner's side of an agent.");
  writeFileSync(
    api,
    [stages, stageTools, ...runner].reduce((left, line) => left.replace(line, ""), text),
  );
  // Why: Only the declarations the public plugin API references belong in the standalone SDK.
  const coreTypes = [
    "agent-lockfile",
    "brief",
    "code-host-error",
    "host-address",
    "commit-identity",
    "inference-protocol",
    "issue-snapshot",
    "issue-source-rate-limit",
    "repository",
    "repository-access",
    "repository-permission",
    "same-model",
    "session-update",
    "source-events",
    "work-scope",
  ];
  for (const name of coreTypes)
    cpSync(join(root, `src/core/${name}.ts`), join(sources, `${name}.ts`));
  writeFileSync(
    join(sources, "core.ts"),
    coreTypes.map((name) => `export * from "./${name}";`).join("\n"),
  );
  cpSync(join(root, "src/git/types.ts"), join(sources, "git.ts"));
  for (const name of [
    "api",
    "agent-api",
    "inference-api",
    "maker-provider",
    "code-host-api",
    "code-host-parts",
    "repository-host",
  ]) {
    const file = join(sources, `${name}.ts`);
    writeFileSync(
      file,
      readFileSync(file, "utf8")
        .replaceAll('"../core"', '"./core"')
        .replaceAll('"../git"', '"./git"'),
    );
  }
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

// Why: An author's schemas and `pluginSettings()` have to use the same Zod.
const built = await Bun.build({
  entrypoints: [entry],
  target: "node",
  format: "esm",
  external: ["zod"],
});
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
      peerDependencies: { zod: paws.dependencies.zod },
    },
    null,
    2,
  )}\n`,
);
console.log(`Wrote @pmdroid/paws-plugin to ${output}`);
