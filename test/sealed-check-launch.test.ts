import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SEALED_INPUTS_PYTHON, sealedCheckCommand } from "../src/runner-worker/sealed-launch";
import { tempHome } from "./helpers";

const PYTHON = "/usr/bin/python3";
const supported = process.platform === "linux" && existsSync(PYTHON);
const input = (source: string, data: string) => ({
  source,
  dest: "/tool/probe",
  sha256: createHash("sha256").update(data).digest("hex"),
  sizeBytes: Buffer.byteLength(data),
  mode: "0400" as const,
});

test.skipIf(!supported)(
  "same-UID staging mutation cannot change a sealed launch descriptor",
  () => {
    const file = join(tempHome(), "probe");
    const text = "verified launch bytes";
    writeFileSync(file, text);
    const result = Bun.spawnSync([
      PYTHON,
      "-I",
      "-B",
      "-c",
      SEALED_INPUTS_PYTHON +
        `metadata = json.loads(sys.argv[1])
protect_process()
fd = seal(metadata)
with open(metadata['source'], 'wb') as source:
    source.write(b'changed staging bytes')
try:
    os.ftruncate(fd, 0)
    sys.exit(4)
except PermissionError:
    pass
try:
    os.write(fd, b'mutated')
    sys.exit(5)
except PermissionError:
    pass
os.lseek(fd, 0, os.SEEK_SET)
sys.stdout.buffer.write(os.read(fd, 4096))
`,
      JSON.stringify(input(file, text)),
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(text);
  },
);

test.skipIf(!supported)("a same-length replacement or symlink before launch is refused", () => {
  const root = tempHome();
  const file = join(root, "probe");
  const expected = input(file, "expected");
  writeFileSync(file, "modified");
  const replaced = Bun.spawnSync(sealedCheckCommand([], ["/bin/true"], [expected]));
  expect(replaced.exitCode).toBe(125);
  expect(replaced.stderr.toString()).toContain("paws sealed launch: refused");
  const link = join(root, "link");
  symlinkSync(file, link);
  const linked = Bun.spawnSync(
    sealedCheckCommand([], ["/bin/true"], [{ ...expected, source: link }]),
  );
  expect(linked.exitCode).toBe(125);
  expect(linked.stderr.toString()).toContain("paws sealed launch: refused");
});

test("an isolated launch rejects ambiguous destinations and invalid hashes", () => {
  const good = input("/temporary/probe", "expected");
  expect(() => sealedCheckCommand([], ["/bin/true"], [good, good])).toThrow("Invalid");
  expect(() =>
    sealedCheckCommand([], ["/bin/true"], [{ ...good, dest: "/tool/../secret" }]),
  ).toThrow("Invalid");
  expect(() => sealedCheckCommand([], ["/bin/true"], [{ ...good, sha256: "wrong" }])).toThrow(
    "Invalid",
  );
});

test.skipIf(!supported || !existsSync("/usr/bin/bwrap"))(
  "a supported namespace receives the sealed bytes as a read-only file",
  () => {
    const file = join(tempHome(), "probe");
    writeFileSync(file, "verified");
    const mounts = ["/usr", "/bin", "/lib", "/lib64"].flatMap((path) =>
      existsSync(path) ? ["--ro-bind", path, path] : [],
    );
    const args = [
      "--unshare-all",
      "--die-with-parent",
      "--clearenv",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      ...mounts,
      "--dir",
      "/tool",
    ];
    const probe = Bun.spawnSync(["/usr/bin/bwrap", ...args, "--", "/bin/true"]);
    const result = Bun.spawnSync(
      sealedCheckCommand(
        args,
        ["/bin/sh", "-c", 'cat /tool/probe; if echo altered > /tool/probe; then exit 9; fi'],
        [input(file, "verified")],
      ),
    );
    if (probe.exitCode !== 0) {
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout.length).toBe(0);
      return;
    }
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("verified");
  },
);
