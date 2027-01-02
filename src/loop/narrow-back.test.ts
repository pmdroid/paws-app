import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../acp";
import { candidateGrowth, candidateSize, narrowBackHandoff } from "./narrow-back";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("a bare mirror leaves out what the candidate's own .gitattributes marks, also in the handoff", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-narrow-back-"));
  roots.push(root);
  const [work, mirror] = [join(root, "work"), join(root, "mirror.git")];
  const run = (...args: string[]) =>
    git(["-C", work, "-c", "user.name=A", "-c", "user.email=a@acme.test", ...args]);
  const write = (path: string, count: number) =>
    writeFileSync(join(work, path), "line\n".repeat(count));
  mkdirSync(join(work, "gen"), { recursive: true });
  await run("init", "-q", "-b", "main");
  await run("commit", "-qm", "base", "--allow-empty");
  const base = (await run("rev-parse", "HEAD")).trim();
  await run("checkout", "-qb", "candidate");
  write("naïve code.ts", 798);
  write("snapshot.json", 30_000);
  write("gen/client.ts", 2_000);
  writeFileSync(join(work, ".gitattributes"), "snapshot.json -diff\n");
  writeFileSync(join(work, "gen/.gitattributes"), "*.ts linguist-generated\n");
  await run("add", "-A");
  await run("commit", "-qm", "change");
  const head = (await run("rev-parse", "HEAD")).trim();
  await run("checkout", "-q", "main");
  await git(["clone", "-q", "--bare", work, mirror]);

  const size = await candidateSize(git, mirror, base, head);
  expect(size).toEqual({ head, lines: 800, files: 3 });
  const growth = candidateGrowth([size], 500)!;
  const handoff = await narrowBackHandoff(git, { repo: mirror, base, growth, findings: "" });
  expect(handoff).toContain("- naïve code.ts (+798 −0)");
  expect(handoff).not.toContain("snapshot.json");
  expect(handoff).not.toContain("gen/client.ts");
});
