import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { packPlugins, preparePlugins, verifyPlugins } from "../scripts/plugin-release";
import { createFakeNpmRegistry } from "../src/agent-catalog";

const FIXTURES = resolve(import.meta.dir, "fixtures");
const ID = "@acme/paws-sample-tracker";
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function fixture() {
  /* Why: The sample imports the plugin API from this repository, so its copy stays beside it. */
  const folder = mkdtempSync(join(FIXTURES, "plugin-tmp-"));
  const output = mkdtempSync(join(tmpdir(), "paws-plugin-release-"));
  folders.push(folder, output);
  cpSync(join(FIXTURES, "plugin-package"), folder, { recursive: true });
  const npm = createFakeNpmRegistry();
  const lines: string[] = [];
  let served = new Uint8Array();
  const given = {
    packages: FIXTURES,
    output,
    registry: npm.registry,
    print: (text: string) => void lines.push(text),
    fetch: async (url: string) => {
      expect(url).toBe(
        "https://registry.npmjs.org/@acme/paws-sample-tracker/-/paws-sample-tracker-1.2.0.tgz",
      );
      return new Response(served);
    },
  };
  const publish = (bytes: Uint8Array<ArrayBuffer>) => {
    served = bytes;
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    npm.publish(ID, "1.2.0", { publishedAt: 0, integrity });
    return integrity;
  };
  const said = () => lines.splice(0).join("\n");
  return { name: basename(folder).slice("plugin-".length), given, npm, publish, said };
}

test("a packed plugin is verified against what npm serves, then never offered again", async () => {
  const { name, given, publish, said } = fixture();
  await expect(verifyPlugins([name], given)).rejects.toThrow("isn't packed here");
  const [archive, ...more] = await preparePlugins([name], given);
  expect(more).toEqual([]);
  expect(basename(archive!)).toBe("acme-paws-sample-tracker-1.2.0.tgz");
  expect(said()).toContain(`${ID} 1.2.0, `);

  expect(await verifyPlugins([name], given)).toBe(false);
  expect(said()).toBe(`MISSING ${ID} 1.2.0 isn't on npm.`);

  const bytes = await Bun.file(archive!).bytes();
  const integrity = publish(bytes);
  expect(await verifyPlugins([name], given)).toBe(true);
  expect(said()).toBe(
    `ok      ${ID} 1.2.0\n        release: { version: "1.2.0", integrity: "${integrity}" }`,
  );

  expect(await preparePlugins([name], given)).toEqual([]);
  expect(said()).toContain(`${ID} 1.2.0 is already on npm.`);
  expect(await Bun.file(archive!).bytes()).toEqual(bytes);

  publish(new Uint8Array([...bytes, 0]));
  expect(await preparePlugins([name], given)).toEqual([]);
  expect(said()).toContain("Give this change a new version.");
});

test("another file on npm fails the check", async () => {
  const { name, given, npm, publish, said } = fixture();
  const [archive] = await packPlugins([name], given);
  const bytes = await Bun.file(archive!).bytes();
  said();

  publish(new Uint8Array([...bytes, 0]));
  expect(await verifyPlugins([name], given)).toBe(false);
  expect(said()).toStartWith(`WRONG   ${ID} 1.2.0`);

  publish(bytes);
  npm.replaceIntegrity(ID, "1.2.0", "sha512-other");
  expect(await verifyPlugins([name], given)).toBe(false);
  expect(said()).toStartWith(`WRONG   ${ID} 1.2.0`);
});

test("GitHub, unknown plugins and folders with no plugin entry aren't packed", async () => {
  for (const name of ["github", "nothing"])
    await expect(packPlugins([name])).rejects.toThrow(`Can't publish ${name}.`);
  const packages = mkdtempSync(join(tmpdir(), "paws-plugin-release-"));
  folders.push(packages);
  mkdirSync(join(packages, "plugin-plain"));
  writeFileSync(join(packages, "plugin-plain/package.json"), '{"name":"plain"}');
  await expect(packPlugins(["plain"], { packages })).rejects.toThrow("Can't publish plain.");
});
