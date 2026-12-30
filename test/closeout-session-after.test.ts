import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Report = {
  pending: string[];
  required: { id: string; status: string; after?: string[]; detail?: string }[];
};

function fixture(items: (command: (id: string, extra?: string) => string) => string[]) {
  const root = mkdtempSync(join(tmpdir(), "paws-closeout-after-"));
  roots.push(root);
  const repo = join(root, "repo");
  const log = join(root, "ran");
  mkdirSync(join(repo, ".agents"), { recursive: true });
  git(repo, ["init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "acme\n");
  commit(repo);
  git(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  const command = (id: string, extra = "") => {
    const exec = JSON.stringify(["sh", "-c", `echo ${id} >> ${log}; test ! -e ${join(root, id)}`]);
    return `  - { id: ${id}, kind: command, gate: beforePR, exec: ${exec}, timeoutSeconds: 60${extra} }`;
  };
  writeFileSync(
    join(repo, ".agents", "closeout.yaml"),
    ['specVersion: "0.1"', "items:", ...items(command), ""].join("\n"),
  );
  writeFileSync(join(repo, "widget.ts"), "export const acme = 1;\n");
  commit(repo);
  const closeout = createCloseoutSession(repo, { policy: async () => workspacePolicyFiles(repo) });
  return {
    closeout,
    report: async () => JSON.parse(await closeout.report()) as Report,
    ran: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    fail: (id: string, on: boolean) =>
      on ? writeFileSync(join(root, id), "") : rmSync(join(root, id), { force: true }),
  };
}

test("in-turn, a check runs after the ones it names, also when it is asked for first", async () => {
  const fx = fixture((command) => [
    command("smoke", ", after: [build]"),
    command("lint"),
    command("build"),
  ]);
  expect((await fx.report()).required.find(({ id }) => id === "smoke")?.after).toEqual(["build"]);
  expect(await fx.closeout.run("smoke")).toContain("smoke passed");
  const order = fx.ran();
  expect(order).toContain("build");
  expect(order.indexOf("smoke")).toBeGreaterThan(order.indexOf("build"));
}, 30_000);

test("in-turn, checks that declare resources never overlap, also after one failed", async () => {
  const sized = (id: string, code = 0) =>
    `  - { id: ${id}, kind: command, gate: beforePR, exec: ["sh", "-c", "mkdir ../busy || exit 9; sleep 0.3; rmdir ../busy; exit ${code}"], timeoutSeconds: 60, resources: { cpus: 1, memory_gb: 1 } }`;
  const fx = fixture(() => [sized("unit", 1), sized("browser"), sized("smoke")]);
  const [unit, browser, smoke] = await Promise.all(
    ["unit", "browser", "smoke"].map((id) => fx.closeout.run(id)),
  );
  expect(unit).toContain("unit failed");
  expect(browser).toContain("browser passed");
  expect(smoke).toContain("smoke passed");
}, 30_000);

test("in-turn, a failed check keeps the ones behind it from running", async () => {
  const fx = fixture((command) => [command("build"), command("smoke", ", after: [build]")]);
  fx.fail("build", true);
  const { pending } = await fx.report();
  expect(pending).toEqual(["build", "smoke"]);
  const answers = await Promise.all(pending.map((id) => fx.closeout.run(id)));
  expect(answers[1]).toStartWith("smoke not run: fix build first.");
  expect(fx.ran()).toEqual(["build"]);

  fx.fail("build", false);
  for (const id of (await fx.report()).pending) await fx.closeout.run(id);
  expect(fx.ran()).toEqual(["build", "build", "smoke"]);
  expect((await fx.report()).pending).toEqual([]);
}, 30_000);

test("in-turn, a check behind a plugin check is left to Closeout and doesn't hold the turn", async () => {
  const fx = fixture((command) => [
    command("test"),
    "  - { id: flow, kind: flow, gate: beforePR, config: {}, after: [test] }",
    command("publish-report", ", after: [flow]"),
  ]);
  expect((await fx.report()).pending).toEqual(["test"]);
  expect(await fx.closeout.run("publish-report")).toBe(
    "publish-report not run: waiting for flow. Closeout runs it after this turn.",
  );
  await fx.closeout.run("test");
  expect(fx.ran()).toEqual(["test"]);
  const report = await fx.report();
  expect(report.pending).toEqual([]);
  expect(report.required.find(({ id }) => id === "publish-report")).toMatchObject({
    status: "missing",
    detail: "waiting for flow; Closeout runs it after this turn",
  });
}, 30_000);

function commit(repo: string): void {
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=Acme", "-c", "user.email=dev@acme.test", "commit", "-qm", "acme"]);
}

function git(repo: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
}
