import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  approvalRules,
  candidatePolicyDigests,
  checksForChange,
  decision,
  mainFixBudget,
  mainNarrowAfterLines,
  mainRerun,
  policyUnread,
  reviewRequirements,
  run,
  trustedMainFile,
  trustedPolicyFiles,
} from "./index";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const candidate = { session: "impl", model: "model", provider: "provider" };
const NOWHERE = "1".repeat(40);

/* Why: A folder with only `master` and no remote. The agent's commit asks for more fix rounds, no
 * approval and a check that always passes.
 */
function folder() {
  const repo = mkdtempSync(join(tmpdir(), "paws-rules-commit-"));
  roots.push(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" })
      .toString()
      .trim();
  git("init", "-q", "-b", "master");
  const commit = (rounds: number, narrow: number, check: string, onFail: string) => {
    const files = {
      ".agents/closeout.yaml": `specVersion: "0.1"
retry: { scope: task, fix_rounds_per_item: ${rounds}, narrow_after_lines: ${narrow} }
items:
  - { id: ${check}, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 30 }
  - { id: shot-${check}, kind: evidence, gate: beforePR, artifact: screenshot, approval: human }
`,
      ".agents/paws.yaml": `version: 1
probes:
  - { id: contract, summary: Nothing is removed., probe: .agents/probe.ts, failOn: P1${onFail} }
`,
      ".agents/probe.ts": "",
    };
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      writeFileSync(join(repo, name), text);
    }
    git("add", ".");
    git("-c", "user.name=Ada", "-c", "user.email=ada@example.invalid", "commit", "-qm", check);
    return git("rev-parse", "HEAD");
  };
  const base = commit(1, 400, "owners", ", onFail: approve");
  const head = commit(9, 0, "agents", "");
  return { repo, base, head };
}

test("every rule of the final checks comes from the base commit, and none from the agent's", async () => {
  const { repo, base, head } = folder();
  expect(await mainFixBudget(repo, base)).toBe(1);
  expect(await mainNarrowAfterLines(repo, base)).toBe(400);
  expect((await approvalRules(repo, base)).map((rule) => rule.id)).toEqual(["contract"]);
  expect(await approvalRules(repo, head)).toEqual([]);

  const file = await trustedMainFile(repo, ".agents/closeout.yaml", undefined, base);
  expect(file).toMatchObject({ ok: true, commit: base });
  expect(file.ok && new TextDecoder().decode(file.bytes!)).toContain("fix_rounds_per_item: 1");
  expect(await trustedPolicyFiles(repo, base)).toMatchObject({ ok: true, absent: false });
  expect(await reviewRequirements(repo, undefined, base)).toMatchObject({ ok: true });
  const checks = await checksForChange({ repo, base, head, policyCommit: base });
  expect(checks?.flatMap((item) => (item.kind === "evidence" ? [item.id] : []))).toEqual([
    "shot-owners",
  ]);

  const at = { repo, base, head, gate: "beforePR" as const, task: "item", policyCommit: base };
  const judged = await decision(at);
  const ids = judged.items.map((item) => item.id);
  expect(ids).toContain("owners");
  expect(ids).not.toContain("agents");
  const digests = await candidatePolicyDigests(repo, [], base);
  const rerun = await mainRerun(repo, base);
  expect(digests).toMatchObject({ digest: rerun!.digest });
  expect(judged.policy.digest).toBe(rerun!.digest);
  expect((await mainRerun(repo, head))!.digest).not.toBe(rerun!.digest);
});

test("a base commit that nobody can read stops the final checks, and says so", async () => {
  const { repo, base, head } = folder();
  const at = { repo, base, head, candidate, gate: "beforePR" as const, policyCommit: NOWHERE };
  let ran = 0;
  const commandRunner = {
    runLogged: () => {
      ran += 1;
      throw new Error("No check may run without its rules");
    },
  };
  for (const stopped of [await decision(at), await run({ ...at, commandRunner })]) {
    expect(stopped).toMatchObject({
      ...{ decision: "blocked", items: [] },
      message: expect.stringContaining(NOWHERE),
    });
    expect(policyUnread(stopped)).toBe(true);
  }
  expect(ran).toBe(0);
  expect(await mainFixBudget(repo, NOWHERE)).toBeNull();
  expect(await reviewRequirements(repo, undefined, NOWHERE)).toMatchObject({
    ...{ ok: false, unread: true },
  });
});

test("a broken policy at the base commit was read, so it isn't an outage", async () => {
  const { repo } = folder();
  writeFileSync(join(repo, ".agents/closeout.yaml"), "items: 1\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args])
      .toString()
      .trim();
  git("-c", "user.name=Ada", "-c", "user.email=ada@example.invalid", "commit", "-qam", "break");
  const base = git("rev-parse", "HEAD");
  const at = { repo, base, head: base, gate: "beforePR" as const, policyCommit: base };
  const stopped = await decision(at);
  expect(stopped).toMatchObject({ decision: "blocked", items: [] });
  expect(policyUnread(stopped)).toBe(false);
});
