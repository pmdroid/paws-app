import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializeImplementationSkills } from "./skill-bundle";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function directory() {
  const root = mkdtempSync(join(tmpdir(), "paws-skills-bundle-"));
  roots.push(root);
  return root;
}
const file = (path: string, data: Uint8Array = new Uint8Array(), executable = false) => ({
  path,
  executable,
  data: Buffer.from(data).toString("base64"),
});
const bundle = (files: unknown) => Buffer.from(JSON.stringify(files));

test("sent skills keep their bytes and executable mode", () => {
  const output = materializeImplementationSkills(
    bundle([
      file("check/SKILL.md", Buffer.from("Check with scripts/run.sh")),
      file("check/scripts/run.sh", Buffer.from("printf checked"), true),
      file("check/binary.dat", Buffer.from([0, 255, 3])),
    ]),
    directory(),
  );
  expect(readFileSync(join(output, "check/binary.dat"))).toEqual(Buffer.from([0, 255, 3]));
  expect(statSync(join(output, "check/scripts/run.sh")).mode & 0o777).toBe(0o700);
  expect(readFileSync(join(output, "check/SKILL.md"), "utf8")).toBe("Check with scripts/run.sh");
});

test("sent skills with traversal, duplicate paths or excessive size are refused", () => {
  const root = directory();
  for (const path of ["../escape", "/absolute/file", "check/.git/config", "check\\file"])
    expect(() => materializeImplementationSkills(bundle([file(path)]), root)).toThrow();
  const entry = file("check/SKILL.md");
  expect(() => materializeImplementationSkills(bundle([entry, entry]), root)).toThrow("Duplicate");
  expect(() =>
    materializeImplementationSkills(bundle([entry, file("check/SKILL.md/child")]), root),
  ).toThrow();
  expect(readdirSync(root)).toEqual([]);
  expect(() => materializeImplementationSkills(new Uint8Array(20 * 1024 * 1024 + 1), root)).toThrow(
    "20 MiB",
  );
});
