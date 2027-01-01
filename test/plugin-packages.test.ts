import { afterAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { runPluginCli } from "../src/plugin-packages";

const FIXTURES = resolve(import.meta.dir, "fixtures");
const folders: string[] = [];
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

/* Why: The sample imports the plugin API from this repository, so its copy stays beside it. */
function sample() {
  const folder = mkdtempSync(join(FIXTURES, "tmp-plugin-"));
  folders.push(folder);
  cpSync(join(FIXTURES, "plugin-package"), folder, { recursive: true });
  return folder;
}

async function paws(command: string, folder: string) {
  const out: string[] = [];
  const code = await runPluginCli(
    [command, folder],
    (text) => out.push(text),
    (text) => out.push(text),
  );
  return { code, text: out.join("\n") };
}

const read = (folder: string, name: string) => readFileSync(join(folder, name), "utf8");
function edit(folder: string, name: string, change: (value: Record<string, unknown>) => void) {
  const value = JSON.parse(read(folder, name));
  change(value);
  writeFileSync(join(folder, name), JSON.stringify(value));
}

describe("plugin packages", () => {
  test("a sample tracker builds, loads and passes the tracker contract", async () => {
    const folder = sample();
    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    const first = read(folder, "dist/paws-plugin.json");
    expect(JSON.parse(first)).toMatchObject({
      format: 1,
      package: "@acme/paws-sample-tracker",
      version: "1.2.0",
      id: "sample-tracker",
      kind: "issue-provider",
      apiVersion: 1,
      entry: "plugin.js",
    });
    expect(JSON.parse(read(folder, "dist/package.json"))).toEqual({
      name: "@acme/paws-sample-tracker",
      version: "1.2.0",
      description: "A tracker plugin that tests build and load",
      type: "module",
      files: ["plugin.js", "paws-plugin.json", "THIRD-PARTY-LICENSES.txt"],
    });

    const checked = await paws("check", folder);
    expect(checked.text).not.toContain("FAIL");
    expect(checked.text).toContain("ok  ");
    expect(checked.code).toBe(0);

    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    expect(read(folder, "dist/paws-plugin.json")).toBe(first);
  });

  test("a package says which settings it has, so its page needs no running plugin", async () => {
    const folder = sample();
    writeFileSync(
      join(folder, "src/index.ts"),
      `const settings = { schemaVersion: 1, scope: "workspace", schema: { type: "object", properties: { enabled: { type: "boolean", title: "Export" }, folder: { type: "string", title: "Folder" } }, additionalProperties: false }, defaults: { folder: "costs" }, repoOverrideKeys: [], secrets: [] };
export default () => ({ costs: { extension: "csv", export() {} }, definition: { kind: "exporter", name: "files", apiVersion: 1, implementationVersion: "1.2.0", needs: [], settings } });`,
    );
    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    expect(JSON.parse(read(folder, "dist/paws-plugin.json"))).toMatchObject({
      settings: {
        defaults: { folder: "costs" },
        schema: { properties: { folder: { title: "Folder" } } },
      },
    });
  });

  test("a package carries the licenses of the libraries it bundles", async () => {
    const folder = sample();
    const entry = `export default () => ({ monitoring: { open() {}, check() {} }, definition: { kind: "exporter", name: "colors", apiVersion: 1, implementationVersion: "1.2.0", needs: [] } });`;
    const library = join(folder, "node_modules/@acme/colors");
    mkdirSync(library, { recursive: true });
    writeFileSync(join(library, "index.js"), "export const red = () => 'red';");
    const describeLibrary = (value: object) =>
      writeFileSync(
        join(library, "package.json"),
        JSON.stringify({ name: "@acme/colors", version: "3.1.0", main: "index.js", ...value }),
      );
    describeLibrary({});
    writeFileSync(
      join(folder, "src/index.ts"),
      `import { red } from "@acme/colors";\nglobalThis.sampleColor = red();\n${entry}`,
    );
    const file = "THIRD-PARTY-LICENSES.txt";
    expect(await paws("build", folder)).toEqual({
      code: 1,
      text: "@acme/colors 3.1.0 has no license, so it can't be published.",
    });

    describeLibrary({ license: "MIT" });
    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    expect(read(folder, `dist/${file}`)).toContain("@acme/colors 3.1.0\n\nLicense: MIT\n");

    describeLibrary({ license: "MIT", version: undefined });
    mkdirSync(join(library, "license"));
    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    expect(read(folder, `dist/${file}`)).toContain("@acme/colors\n\nLicense: MIT\n");
    describeLibrary({ license: "MIT" });

    writeFileSync(join(library, "LICENSE.md"), "Copyright Acme\n");
    mkdirSync(join(library, "vendor"));
    writeFileSync(
      join(library, "vendor/red.js"),
      "/* Copyright Red Ltd */\n/* Says red. */\nexport const red = () => 'red';",
    );
    writeFileSync(join(library, "vendor/NOTICE"), "Red is a mark\n");
    writeFileSync(join(library, "index.js"), "export { red } from './vendor/red.js';");
    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    expect(read(folder, `dist/${file}`)).toContain(
      "@acme/colors 3.1.0\n\nCopyright Acme\n\nRed is a mark\n\n/* Copyright Red Ltd */\n",
    );
    expect(JSON.parse(read(folder, "dist/package.json")).files).toContain(file);

    writeFileSync(join(folder, "src/index.ts"), entry);
    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    expect(existsSync(join(folder, "dist", file))).toBe(false);
    expect(JSON.parse(read(folder, "dist/package.json")).files).not.toContain(file);
  });

  test("a changed or unsafe package is refused before its code runs", async () => {
    const built = sample();
    expect(await paws("build", built)).toMatchObject({ code: 0 });
    const cases: [string, (folder: string) => void][] = [
      [
        "doesn't match the checksum",
        (folder) => writeFileSync(join(folder, "dist/plugin.js"), "globalThis.ranPlugin = true;"),
      ],
      [
        "is a link",
        (folder) => {
          rmSync(join(folder, "dist/plugin.js"));
          symlinkSync(join(built, "dist/plugin.js"), join(folder, "dist/plugin.js"));
        },
      ],
      ["can't be read", (folder) => rmSync(join(folder, "dist/plugin.js"))],
      [
        "is too large",
        (folder) =>
          writeFileSync(join(folder, "dist/plugin.js"), Buffer.alloc(10 * 1024 * 1024 + 1)),
      ],
      [
        "invalid: entry",
        (folder) => edit(folder, "dist/paws-plugin.json", (m) => (m.entry = "../plugin.js")),
      ],
      [
        "needs plugin API version 9",
        (folder) => edit(folder, "dist/paws-plugin.json", (m) => (m.apiVersion = 9)),
      ],
      [
        "package format that this Paws can't read",
        (folder) => edit(folder, "dist/paws-plugin.json", (m) => (m.format = 2)),
      ],
      [
        "belongs to one of Paws' own plugins",
        (folder) => edit(folder, "dist/paws-plugin.json", (m) => (m.id = "jira")),
      ],
      [
        "older than package.json",
        (folder) => edit(folder, "package.json", (m) => (m.version = "1.3.0")),
      ],
    ];
    for (const [message, change] of cases) {
      const folder = mkdtempSync(join(FIXTURES, "tmp-plugin-"));
      folders.push(folder);
      cpSync(built, folder, { recursive: true });
      change(folder);
      const result = await paws("check", folder);
      expect(result.text).toContain(message);
      expect(result.code).toBe(1);
    }
    expect(globalThis).not.toHaveProperty("ranPlugin");
  });

  test("a manifest that hides what the code needs is refused", async () => {
    const folder = sample();
    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    edit(folder, "dist/paws-plugin.json", (manifest) => (manifest.needs = ["storeEvidence"]));
    expect(await paws("check", folder)).toEqual({
      code: 1,
      text: "The plugin's code and its manifest differ in: needs.",
    });
  });

  test("the manifest names the sites that a plugin may open, and hides none", async () => {
    const folder = sample();
    const source = (hosts: string[], rest = "") =>
      writeFileSync(
        join(folder, "src/index.ts"),
        `export default () => ({ costs: { extension: "csv", export() {} }${rest}, definition: { kind: "exporter", name: "colors", apiVersion: 1, implementationVersion: "1.2.0", needs: [], hosts: ${JSON.stringify(hosts)}, settings: { schemaVersion: 1, scope: "workspace", schema: { type: "object", properties: { enabled: { type: "boolean", title: "Export" } } }, actions: [{ id: "test", label: "Test", kind: "check" }] } } });`,
      );
    source(["app.sample.example"]);
    expect((await paws("build", folder)).text).toContain("runAction");
    source(["app.sample.example"], ", async runAction() {}");
    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    expect(JSON.parse(read(folder, "dist/paws-plugin.json"))).toMatchObject({
      hosts: ["app.sample.example"],
    });
    edit(folder, "dist/paws-plugin.json", (manifest) => delete manifest.hosts);
    expect(await paws("check", folder)).toEqual({
      code: 1,
      text: "The plugin's code and its manifest differ in: hosts.",
    });
  });

  test("the build refuses a wrong version, a reserved ID and an incomplete plugin", async () => {
    const version = sample();
    edit(version, "package.json", (value) => (value.version = "2.0.0"));
    expect((await paws("build", version)).text).toContain(
      "package.json has version 2.0.0, but the plugin says 1.2.0",
    );

    const write = (folder: string, name: string, rest: string, kind = "issue-provider") =>
      writeFileSync(
        join(folder, "src/index.ts"),
        `export default () => ({ definition: { kind: "${kind}", name: "${name}", apiVersion: 1, implementationVersion: "1.2.0", needs: [] }${rest} });`,
      );
    const reserved = sample();
    write(
      reserved,
      "linear",
      ', label: "Linear", start() {}, callback() {}, disconnect() {}, provider() {}',
    );
    expect((await paws("build", reserved)).text).toContain(
      `The ID "linear" belongs to one of Paws' own plugins.`,
    );

    // Why: A Closeout file says only "accessibility", so another plugin must not take that name under any kind.
    const extension = ["extension", ", configSchema: true", "check: { run() {} }"];
    for (const [name, [kind, options, parts]] of [
      ["accessibility", extension],
      ["rulecheck", extension],
      ["linear", extension],
      ["claude", extension],
      ["review", extension],
    ] as const) {
      writeFileSync(
        join(reserved, "src/index.ts"),
        `export default () => ({ definition: { kind: "${kind}", name: "${name}", apiVersion: 1, implementationVersion: "1.2.0", needs: []${options} }, ${parts} });`,
      );
      expect((await paws("build", reserved)).text).toContain(
        `The ID "${name}" belongs to one of Paws' own plugins.`,
      );
    }

    // Why: Only Paws' own steps have this kind now.
    const old = sample();
    write(old, "shelf", ', phase: "verify", run() {}', "stage");
    expect((await paws("build", old)).text).toContain(
      'A check is part of a general plugin. Give the plugin the kind "extension" and export the check as "check".',
    );

    const incomplete = sample();
    write(incomplete, "half", ', label: "Half", start() {}');
    expect((await paws("build", incomplete)).text).toContain(
      "Missing: callback, disconnect, provider.",
    );
    write(incomplete, "half", ', costs: { extension: "../csv" }', "exporter");
    expect((await paws("build", incomplete)).text).toContain(
      'Missing: costs.export, costs.extension, the setting "enabled".',
    );
    write(incomplete, "half", ", monitoring: {}", "exporter");
    expect((await paws("build", incomplete)).text).toContain("Missing: monitoring.open.");
    write(incomplete, "half", "", "exporter");
    expect((await paws("build", incomplete)).text).toContain(
      "Missing: costs, monitoring or alerts.",
    );

    write(incomplete, "half", ', alerts: { kind: "chat", services: [] }', "exporter");
    expect((await paws("build", incomplete)).text).toContain("alert destination owner");
    write(incomplete, "alert-email", ', alerts: { kind: "email", fields: [] }', "exporter");
    expect((await paws("build", incomplete)).text).toContain("email settings or delivery");
    write(
      incomplete,
      "alert-chat",
      ', alerts: { kind: "chat", services: [{id:"one",label:"One"}],webhook:{label:"URL",hint:"Use HTTPS"},format(){} }',
      "exporter",
    );
    expect((await paws("build", incomplete)).text).toContain(
      'The ID "alert-chat" belongs to one of Paws',
    );
    const outside = sample();
    edit(outside, "package.json", (value) => {
      value.paws = { label: "Outside", entry: "../plugin-package/src/index.ts" };
    });
    expect((await paws("build", outside)).text).toContain("is outside the plugin folder");
  });

  test("settings that JSON can't express are refused with their name, in the build and in the check", async () => {
    const folder = sample();
    const write = (rule: string) =>
      writeFileSync(
        join(folder, "src/index.ts"),
        `import { z } from "zod";
import { pluginSettings } from "../../../../src/plugins/api";
const values = z.strictObject({ enabled: z.boolean().meta({ title: "Export" }), folder: z.string()${rule}.meta({ title: "Folder" }) });
const settings = pluginSettings({ schemaVersion: 1, scope: "workspace", values });
export default () => ({ costs: { extension: "csv", export() {} }, definition: { kind: "exporter", name: "files", apiVersion: 1, implementationVersion: "1.2.0", needs: [], settings } });`,
      );
    const refused = {
      code: 1,
      text: `Plugin settings, "folder": JSON Schema has no match for .refine(). Check it in the plugin's own code.`,
    };
    edit(folder, "package.json", (value) => {
      value.paws = { label: "Files", entry: "src/index.ts" };
    });
    write("");
    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    expect(await paws("check", folder)).toMatchObject({ code: 0 });

    write(".refine((path) => path !== '/')");
    expect(await paws("build", folder)).toEqual(refused);

    const built = await Bun.build({ entrypoints: [join(folder, "src/index.ts")], target: "bun" });
    const code = new Uint8Array(await built.outputs[0]!.arrayBuffer());
    writeFileSync(join(folder, "dist/plugin.js"), code);
    const sha256 = new Bun.CryptoHasher("sha256").update(code).digest("hex");
    edit(folder, "dist/paws-plugin.json", (manifest) => (manifest.sha256 = sha256));
    expect(await paws("check", folder)).toEqual(refused);
  });

  test("a failed contract check fails the command", async () => {
    const folder = sample();
    const path = join(folder, "contract.ts");
    writeFileSync(path, read(folder, "contract.ts").replace('"SAMPLE-1" },', '"WRONG-1" },'));
    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    const result = await paws("check", folder);
    expect(result.text).toContain("FAIL");
    expect(result.code).toBe(1);
  });

  test("a code host builds, loads and passes the code host contract", async () => {
    const folder = sample();
    writeFileSync(
      join(folder, "src/index.ts"),
      `import { createFakeCodeHost } from "../../../../src/plugins/fake-code-host";
export default () => {
  const { plugin, ...fixture } = createFakeCodeHost();
  const definition = { ...plugin.definition, implementationVersion: "1.2.0" };
  return { ...plugin, definition, fixture };
};`,
    );
    writeFileSync(
      join(folder, "contract.ts"),
      "export default (plugin) => ({ plugin, ...plugin.fixture });",
    );
    expect(await paws("build", folder)).toMatchObject({ code: 0 });
    const checked = await paws("check", folder);
    expect(checked.text).not.toContain("FAIL");
    expect(checked.text).toContain("ok   it never merges an old head or an old base");
    expect(checked.code).toBe(0);
  });

  test("the command explains itself", async () => {
    expect(await paws("publish", "x")).toMatchObject({ code: 2 });
  });
});
