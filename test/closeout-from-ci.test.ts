import { expect, mock, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CiResult } from "../src/closeout-spec";
import { setJournalSink } from "../src/journal";
import { ciFailureDetails } from "../src/loop/item-ci";
import { buildCheckRecord } from "../src/closeout";
import { decideCloseoutGate, evidencePath, runCloseoutGate } from "../src/closeout/run";
import { createCiHost } from "./ci-host";

const exec = promisify(execFile);
const FAILED_LOG =
  "error: expect(received).toBe(expected)\nExpected: 1\nReceived: 2\n(fail) payment retries [2.00ms]";
const RUN = "https://github.com/pmdroid/paws-app/actions/runs/77";
const COMMAND = "console.log(1234); process.exit(1)";

const POLICY = [
  'specVersion: "0.1"',
  "retry:",
  "  maxFailedAttemptsPerItem: 3",
  "  scope: task",
  "items:",
  "  - id: test",
  "    kind: command",
  "    gate: beforePR",
  `    exec: ["bun", "-e", "${COMMAND}"]`,
  "    timeoutSeconds: 30",
  '    ci: "test (*)"',
  "  - id: links",
  "    kind: command",
  "    gate: beforePR",
  '    exec: ["bun", "-e", "process.exit(0)"]',
  "    timeoutSeconds: 30",
  "  - id: review",
  "    kind: review",
  "    gate: beforePR",
  "    skill: .agents/skills/review/SKILL.md",
  "    independence:",
  "      differentSession: true",
  "      differentModel: true",
  "    failOn: P1",
  "",
].join("\n");

test("a check taken from CI is recorded with its run; the rest and the review run", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paws-from-ci-"));
  const journal: string[] = [];
  const restore = setJournalSink((line) => journal.push(line));
  try {
    const repo = await seed(root);
    let reviews = 0;
    const input = {
      worktree: repo.dir,
      taskId: "PAS-876-task",
      base: repo.base,
      candidate: { session: "impl", model: "claude", provider: "anthropic" },
      pawsHome: repo.pawsHome,
      reviewer: {
        async review() {
          reviews += 1;
          return { session: "codex", model: "codex", provider: "openai", findings: [] };
        },
      },
    };

    const first = await runCloseoutGate(input);
    expect(first.outcome).toBe("exhausted");
    expect(first.handoff).toContain("test output:\nSTDOUT\n1234");
    expect(first.decision?.items.find((item) => item.id === "test")).toMatchObject({
      state: "failed",
      message: "command exited 1",
    });

    await writeFile(path.join(repo.dir, "fix.txt"), "fix\n");
    const head = await commit(repo.dir, "fix");
    const recheck = await runCloseoutGate({
      ...input,
      fromCi: [
        {
          id: "test",
          run: RUN,
          checks: [
            { name: "test (0/2)", conclusion: "success", url: `${RUN}/job/1` },
            { name: "test (1/2)", conclusion: "success", url: `${RUN}/job/2` },
          ],
        },
        { id: "links", run: RUN, checks: [{ name: "links", conclusion: "success", url: null }] },
      ],
    });
    expect(recheck.outcome).toBe("accepted");
    expect(recheck.decision?.items).toEqual([
      {
        id: "test",
        kind: "command",
        state: "passed",
        attempt: 1,
        message: `from CI run ${RUN}: \`test (0/2)\` success, \`test (1/2)\` success`,
        ci: { run: RUN, checks: [expect.anything(), expect.anything()] },
      },
      { id: "links", kind: "command", state: "passed", attempt: 1, message: "exited 0" },
      expect.objectContaining({ id: "review", state: "passed" }),
    ]);
    expect(recheck.summary).toContain(`from CI run ${RUN}`);
    expect(reviews).toBe(2);

    const records = await recordsAt(evidencePath(input.taskId, repo.pawsHome), head);
    expect(records.find((record) => record.itemId === "test")).toMatchObject({
      exec: { argv: ["bun", "-e", COMMAND], exitCode: 0, durationMs: 0 },
      artifacts: [],
      ci: { run: RUN, checks: [{ name: "test (0/2)" }, { name: "test (1/2)" }] },
    });
    expect(records.find((record) => record.itemId === "links")?.ci).toBeUndefined();

    await writeFile(path.join(repo.dir, "again.txt"), "again\n");
    await commit(repo.dir, "again");
    const run = `${RUN}/attempts/2`;
    const red = { name: "test (1/2)", conclusion: "failure", url: null };
    const jobs = [{ name: red.name, state: "failed", log: FAILED_LOG } as const];
    const { host } = createCiHost([
      { id: 77, attempt: 2, commit: head, state: "failed", url: run, jobs },
    ]);
    const failed = await runCloseoutGate({
      ...input,
      fromCi: [{ id: "test", run, checks: [red] }],
      ciFailureDetails: (ci, asLog) =>
        ciFailureDetails(host, "pmdroid/paws-app", head, ci, undefined, asLog),
    });
    expect(failed.handoff).toContain(`See the CI run: ${run}\n\n- test (1/2): payment retries`);
    expect(buildCheckRecord(failed).checks[0]?.output).toBe(FAILED_LOG);
    const fallback = await decideCloseoutGate(input);
    expect(fallback.handoff).toEndWith(`See the CI run: ${run}`);
    expect(journal.join("\n")).not.toContain("operation=run.repairFeedback.push");

    const unparsed = createCiHost([
      {
        ...{ id: 77, attempt: 2, commit: head, state: "failed" as const, url: run },
        jobs: [{ name: red.name, state: "failed", log: "src/a.ts:3 no-unused-vars\nexit 1" }],
      },
    ]).host;
    const linted = await decideCloseoutGate({
      ...input,
      ciFailureDetails: (ci, asLog) =>
        ciFailureDetails(unparsed, "pmdroid/paws-app", head, ci, undefined, asLog),
    });
    expect(linted.handoff).toEndWith(`See the CI run: ${run}`);
    expect(buildCheckRecord(linted).checks[0]?.output).toBe("src/a.ts:3 no-unused-vars\nexit 1");

    const strict = await seed(path.join(root, "strict"), POLICY.replace("Item: 3", "Item: 1"));
    const spent = await runCloseoutGate({
      ...{ ...input, worktree: strict.dir, base: strict.base, pawsHome: strict.pawsHome },
      fromCi: [{ id: "test", run, checks: [red], log: "lint broke" }],
    });
    expect(spent.decision?.items[0]?.state).toBe("exhausted");
    expect(buildCheckRecord(spent).checks[0]?.output).toBe("lint broke");

    const links = '    exec: ["bun", "-e", "process.exit(0)"]\n    timeoutSeconds: 30\n';
    const mapped = `${links.replace("exit(0)", "exit(1)")}    ci: "test (*)"\n`;
    const later = await seed(path.join(root, "later"), POLICY.replace(links, mapped));
    const ci = Promise.withResolvers<CiResult | null>();
    const wait = mock(() => ci.promise);
    const lint = await runCloseoutGate({
      ...input,
      worktree: later.dir,
      base: later.base,
      fromCi: [{ id: "test", later: wait }],
    });
    expect(lint.decision?.items.find((item) => item.id === "links")?.message).toBe(
      "command exited 1",
    );
    expect(lint.outcome).not.toBe("accepted");
    expect(lint.decision?.items.find((item) => item.id === "test")?.state).not.toBe("passed");
    expect(wait).not.toHaveBeenCalled();
  } finally {
    restore();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

async function seed(root: string, policy = POLICY) {
  const dir = path.join(root, "repo");
  const pawsHome = path.join(root, "paws");
  await mkdir(pawsHome, { recursive: true });
  await exec("git", ["init", "--bare", "-b", "main", path.join(root, "origin.git")]);
  await exec("git", ["clone", path.join(root, "origin.git"), dir]);
  await mkdir(path.join(dir, ".agents/skills/review"), { recursive: true });
  await writeFile(path.join(dir, ".agents/closeout.yaml"), policy);
  await writeFile(path.join(dir, ".agents/skills/review/SKILL.md"), "# Review\n");
  const base = await commit(dir, "init");
  await exec("git", ["-C", dir, "push", "origin", "HEAD:main"]);
  await writeFile(path.join(dir, "change.txt"), "change\n");
  await commit(dir, "change");
  return { dir, pawsHome, base };
}

async function recordsAt(
  dir: string,
  head: string,
): Promise<Array<{ itemId: string; head: string; ci?: unknown }>> {
  const found: Array<{ itemId: string; head: string; ci?: unknown }> = [];
  const walk = async (at: string): Promise<void> => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const file = path.join(at, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.name.endsWith(".json")) {
        const record = JSON.parse(await readFile(file, "utf8"));
        if (record.head === head && record.recordType === "command") found.push(record);
      }
    }
  };
  await walk(path.join(dir, "evidence"));
  return found;
}

async function commit(dir: string, message: string): Promise<string> {
  await exec("git", ["-C", dir, "add", "."]);
  await exec("git", [
    "-C",
    dir,
    "-c",
    "user.email=paws-test@example.com",
    "-c",
    "user.name=Paws Test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    message,
  ]);
  return (await exec("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim();
}
