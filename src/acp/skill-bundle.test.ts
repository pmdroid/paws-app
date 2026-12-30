import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleImplementationSkills, materializeImplementationSkills } from "./skill-bundle";
import { loadImplementationSkills } from "./skills";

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

test("skills from plugins make a bundle that a runner loads without any other skill", () => {
  const parent = directory();
  const bytes = bundleImplementationSkills([
    { name: "findings-triage", files: { "SKILL.md": "Triage é", "examples/good.md": "Good" } },
    { name: "notes-keep", files: { "SKILL.md": "Keep notes" } },
  ])!;
  const root = materializeImplementationSkills(bytes, parent);
  expect(readFileSync(join(root, "findings-triage/examples/good.md"), "utf8")).toBe("Good");
  expect(statSync(join(root, "findings-triage/SKILL.md")).mode & 0o111).toBe(0);
  const { prompt, roots: loaded } = loadImplementationSkills({ root, worktree: directory() });
  expect(loaded.map((path) => path.split("/").at(-1))).toEqual(["findings-triage", "notes-keep"]);
  expect(prompt).toContain("Triage é");
});

test("skills that don't fit a turn make no bundle", () => {
  const skill = (name: string, files: Record<string, string>) => ({
    name,
    files: { "SKILL.md": "s", ...files },
  });
  const many = (count: number) => Array.from({ length: count }, (_, index) => index);
  const texts = Object.fromEntries(many(1000).map((index) => [`${index}.md`, "x"]));
  const big = { "big.md": "x".repeat(1024 * 1024) };
  expect(bundleImplementationSkills(many(100).map((id) => skill(`s${id}`, {})))).not.toBeNull();
  expect(bundleImplementationSkills(many(101).map((id) => skill(`s${id}`, {})))).toBeNull();
  expect(bundleImplementationSkills([skill("files", texts)])).toBeNull();
  expect(bundleImplementationSkills(many(15).map((id) => skill(`s${id}`, big)))).toBeNull();
  expect(bundleImplementationSkills([skill("s", big)], 1024 * 1024)).toBeNull();
  expect(
    bundleImplementationSkills([{ name: "long", files: { "SKILL.md": "x".repeat(1048577) } }]),
  ).toBeNull();
});
