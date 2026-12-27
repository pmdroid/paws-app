import { verifyGuest } from "./guest";
import { report } from "./report";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const matrix = readFileSync(resolve(import.meta.dir, "matrix.md"), "utf8");

export const rows = matrix
  .split("\n")
  .filter((line) => line.startsWith("|"))
  .map((line) =>
    line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim()),
  );

export const families = rows.filter(([id]) => /^F\d+$/.test(id!));

export function checksFor(ids: string[]) {
  const tests = new Set<string>();
  const proofs = new Set<string>();
  for (const id of ids) {
    const row = families.find(([key]) => key === id);
    if (!row) throw new Error(`Unknown workflow ${id}`);
    for (const link of row[3]!.split(", ")) {
      const match = /^\[([\w.-]+)\]\(\.\.\/\.\.\/\.\.\/((?:test|src)\/(?:[\w-]+\/)*\1\.ts)\)$/.exec(
        link,
      );
      if (!match) throw new Error(`${id} has an invalid check link: ${link}`);
      const [, name, path] = match;
      if (!statSync(resolve(root, path!)).isFile()) throw new Error(`${id} needs ${path}`);
      if (path!.endsWith(".test.ts")) tests.add(path!);
      else if (path === `test/proofs/${name}.ts` && name !== "harness") proofs.add(name!);
      else throw new Error(`${id} links to a non-runnable check: ${path}`);
    }
  }
  if (families.every(([id]) => ids.includes(id!))) {
    const missing = readdirSync(join(root, "test/proofs")).filter(
      (file) => file.endsWith(".ts") && file !== "harness.ts" && !proofs.has(file.slice(0, -3)),
    );
    if (missing.length) throw new Error("Unlinked workflow proofs " + missing.join(", "));
  }
  return { tests: [...tests], proofs: [...proofs] };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const guest = args.includes("--guest");
  const kvm = args.includes("--kvm");
  const image = process.env.PAWS_TEST_VM_IMAGE;
  const browser = guest || kvm || args.includes("--browser");
  const selected = args.filter((arg) => !["--browser", "--guest", "--kvm"].includes(arg));
  const ids = args.includes("--all") ? families.map(([id]) => id!) : [...new Set(selected)];
  if (
    !ids.length ||
    (guest && kvm) ||
    ((guest || kvm) && (!image || !ids.includes("F57"))) ||
    (browser && !ids.includes("F66")) ||
    (args.includes("--all") && selected.length !== 1)
  )
    throw new Error(
      "Choose workflow IDs or --all. Use --browser with F66 or one of --guest and --kvm with F57, F66 and PAWS_TEST_VM_IMAGE.",
    );
  const { tests, proofs } = checksFor(ids);
  const parent = resolve(process.env.PAWS_EVIDENCE_DIR ?? join(root, "proof-evidence"));
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, "matrix-"));
  const git = (...cmd: string[]) => {
    const result = Bun.spawnSync(["git", ...cmd], { cwd: root });
    return result.exitCode === 0 ? result.stdout.toString().trim() : "unknown";
  };
  const revision =
    git("rev-parse", "--short=12", "HEAD") +
    (git("status", "--porcelain", "--untracked-files=no") ? " (modified)" : "");
  const run = async (...command: string[]) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", ...command], {
      cwd: root,
      stdout: "inherit",
      stderr: "inherit",
      env: { ...process.env, PAWS_EVIDENCE_DIR: directory },
    });
    const interrupt = () => {
      child.kill("SIGTERM");
      process.exitCode = 130;
    };
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    const code = await child.exited;
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    if (process.exitCode === 130) process.exit(130);
    if (code === 0) return true;
    process.exitCode = 1;
    return false;
  };
  console.log(
    `Running ${ids.length} families, ${tests.length} test files and ${proofs.length} proofs at ${revision}. Evidence in ${directory}`,
  );
  if (tests.length)
    await run(
      "test",
      "--parallel=3",
      "--timeout=30000",
      "--no-orphans",
      "--reporter=junit",
      "--reporter-outfile=" + join(directory, "tests.xml"),
      ...tests,
    );
  if (proofs.length) await run("scripts/verify-proof.ts", ...proofs);
  const captured =
    browser &&
    (await run("run", "build:dashboard")) &&
    (await run(".agents/skills/verify-paws/live.ts", "--scripted", ...(kvm ? ["--kvm"] : [])));
  let vmResult: "Workflow" | "Pass" | "Fail" | "Not run" = "Not run";
  if (kvm) vmResult = captured ? "Workflow" : "Fail";
  if (guest && captured && image) {
    try {
      verifyGuest(directory, image);
      vmResult = "Pass";
    } catch (error) {
      vmResult = "Fail";
      console.error("Guest checkout failed", error);
      process.exitCode = 1;
    }
  }
  const success = report(
    directory,
    ids.map((id) => ({ id, ...checksFor([id]) })),
    revision,
    browser ? (captured ? "Pass" : "Fail") : "Not run",
    vmResult,
  );
  console.log(join(directory, "matrix-results.md"));
  if (!success) process.exitCode = 1;
}
