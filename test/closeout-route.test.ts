import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  createCloseoutGate,
  formatPullRequestCloseout,
  formatEvidenceSummary,
  formatStoredPullRequestCloseout,
  runCloseoutGate,
} from "../src/closeout";
import {
  createCloseoutSession,
  checksForChange,
  mainTestChecks,
  workspacePolicyFiles,
  type CloseoutRoute,
} from "../src/closeout-spec";
import { profileNotes } from "../src/closeout/summary";
import { applyProfile } from "../src/closeout-spec/evaluate/profile";
import type { ResolvedPolicy } from "../src/closeout-spec/types";

const exec = promisify(execFile);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const LIGHT: CloseoutRoute = {
  name: "config-only",
  profile: "light",
  paths: ["config/**"],
  maxFiles: 2,
  maxLines: 10,
  highRiskGlobs: [],
};
const FULL_PLUS: CloseoutRoute = { ...LIGHT, profile: "thorough" };
const BY = "skipped by profile light of route config-only";

function review(id: string): string[] {
  return [
    `  - id: ${id}`,
    "    kind: review",
    "    gate: beforePR",
    "    skill: .agents/skills/review/SKILL.md",
    "    independence:",
    "      differentSession: true",
    "      differentModel: true",
    "    failOn: P1",
  ];
}

async function seed(options: {
  change: Record<string, string>;
  highRisk?: string;
  resources?: { slow: string; extra: string };
}) {
  const { resources } = options;
  const root = mkdtempSync(path.join(tmpdir(), "paws-route-"));
  roots.push(root);
  const dir = path.join(root, "repo");
  await exec("git", ["init", "--bare", "-b", "main", path.join(root, "origin.git")]);
  await exec("git", ["clone", path.join(root, "origin.git"), dir]);
  await mkdir(path.join(dir, ".agents/skills/review"), { recursive: true });
  await writeFile(
    path.join(dir, ".agents/closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      "  - id: check",
      "    kind: command",
      "    gate: beforePR",
      '    exec: ["true"]',
      "    timeoutSeconds: 30",
      ...review("independent-review"),
      ...review("security-review"),
      "  - id: slow",
      "    kind: command",
      "    gate: beforePR",
      `    exec: ["sh", "-c", "echo slow >> ${path.join(root, "ran")}"]`,
      "    timeoutSeconds: 30",
      ...(resources ? [`    resources: ${resources.slow}`] : []),
      "  - id: extra",
      "    kind: command",
      "    gate: beforePR",
      `    exec: ["sh", "-c", "echo extra >> ${path.join(root, "ran")}"]`,
      "    timeoutSeconds: 30",
      ...(resources ? [`    resources: ${resources.extra}`] : []),
      '    paths: ["never/**"]',
      "    optional: true",
      "profiles:",
      "  light:",
      "    skip: [independent-review, slow]",
      "  thorough:",
      "    skip: [slow]",
      "    add: [extra]",
    ].join("\n"),
  );
  await writeFile(path.join(dir, ".agents/skills/review/SKILL.md"), "# Review\n");
  if (options.highRisk) {
    await mkdir(path.join(dir, ".paws"));
    await writeFile(path.join(dir, ".paws/high-risk-paths"), `${options.highRisk}\n`);
  }
  const base = await commit(dir, "init");
  await exec("git", ["-C", dir, "push", "origin", "HEAD:main"]);
  for (const [file, text] of Object.entries(options.change)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  const head = await commit(dir, "change");
  const reviewed: string[] = [];
  const input = {
    worktree: dir,
    taskId: "ACME-1-task",
    base,
    head,
    candidate: { session: "impl", model: "claude", provider: "anthropic" },
    pawsHome: path.join(root, "paws"),
    reportDir: path.join(root, "report"),
    reviewer: {
      async review(request: { itemId: string }) {
        reviewed.push(request.itemId);
        return { session: "codex", model: "codex", provider: "openai", findings: [] };
      },
    },
  };
  const ran = () => {
    const file = path.join(root, "ran");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").sort() : [];
  };
  return { dir, root, input, ran, reviewed: () => [...reviewed].sort() };
}

async function commit(dir: string, message: string): Promise<string> {
  await exec("git", ["-C", dir, "add", "-A"]);
  await exec("git", [
    "-C",
    dir,
    "-c",
    "user.name=A",
    "-c",
    "user.email=a@b.c",
    "commit",
    "-qm",
    message,
  ]);
  return (await exec("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim();
}

function rows(result: Awaited<ReturnType<typeof runCloseoutGate>>) {
  return Object.fromEntries(
    (result.decision?.items ?? []).map((item) => [item.id, `${item.state}: ${item.message}`]),
  );
}

const FITS = { "config/app.yaml": "a: 1\n" };

test("a profile skips its checks on a fitting change and the summary says so", async () => {
  const repo = await seed({ change: FITS });
  const result = await runCloseoutGate({ ...repo.input, route: LIGHT });
  expect(result.outcome).toBe("accepted");
  expect(repo.reviewed()).toEqual(["security-review"]);
  expect(repo.ran()).toEqual([]);
  expect(rows(result)).toMatchObject({
    "independent-review": `skipped: ${BY}`,
    slow: `skipped: ${BY}`,
    extra: "skipped: optional, no profile added it",
  });
  const line = "Skipped by profile `light` of route `config-only`: `independent-review`, `slow`.";
  const verdict = JSON.parse(
    readFileSync(path.join(repo.input.reportDir, "closeout-verdict.json"), "utf8"),
  ) as { notes?: string[] };
  expect(verdict.notes).toEqual([line]);
  const { worktree, taskId, base, head, ...options } = repo.input;
  const decided = await createCloseoutGate(options).decide({
    worktree,
    taskId,
    baseSha: base,
    headSha: head,
    route: LIGHT,
  });
  expect(decided.decision).toBe("accepted");
  const text = formatStoredPullRequestCloseout(decided.summary, "Risk: normal");
  expect(text).toContain(line);
  expect(text).toContain("Optional, no profile added it: extra");
});

test("without a route every check runs but the optional ones", async () => {
  const repo = await seed({ change: FITS });
  const result = await runCloseoutGate(repo.input);
  expect(result.outcome).toBe("accepted");
  expect(repo.reviewed()).toEqual(["independent-review", "security-review"]);
  expect(repo.ran()).toEqual(["slow"]);
  expect(rows(result)["extra"]).toBe("skipped: optional, no profile added it");
});

for (const [name, change, highRisk, reason] of [
  ["over maxLines", { "config/app.yaml": "x\n".repeat(11) }, undefined, "11 lines"],
  [
    "over maxFiles",
    { "config/a.yaml": "a\n", "config/b.yaml": "b\n", "config/c.yaml": "c\n" },
    undefined,
    "3 files",
  ],
  [
    "a path outside the route",
    { "config/app.yaml": "a\n", "src/app.ts": "a\n" },
    undefined,
    "src/app.ts",
  ],
  ["a path in .paws/high-risk-paths at the base", FITS, "config/app.yaml", "config/app.yaml"],
] as const) {
  test(`${name}: the profile skips nothing, still adds its checks and says why`, async () => {
    const repo = await seed({ change, ...(highRisk ? { highRisk } : {}) });
    const result = await runCloseoutGate({ ...repo.input, route: FULL_PLUS });
    expect(result.outcome).toBe("accepted");
    expect(repo.reviewed()).toEqual(["independent-review", "security-review"]);
    expect(repo.ran()).toEqual(["extra", "slow"]);
    const notes = profileNotes(result.decision);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toStartWith("Profile thorough of route config-only skipped no check. ");
    expect(notes[0]).toContain(reason);
    const stored = formatStoredPullRequestCloseout(formatEvidenceSummary(result), "Risk: normal");
    expect(stored).toContain(notes[0]!);
  });
}

test("a profile that the policy lacks blocks before any check runs", async () => {
  const repo = await seed({ change: FITS });
  const result = await runCloseoutGate({ ...repo.input, route: { ...LIGHT, profile: "gone" } });
  expect(result.outcome).toBe("blocked");
  expect(repo.ran()).toEqual([]);
  expect(repo.reviewed()).toEqual([]);
  expect(formatEvidenceSummary(result)).toContain(
    "The route config-only asks for the profile gone, which .agents/closeout.yaml does not have.",
  );
});

test("a change that can't be read or compared skips nothing and still adds", () => {
  const items = [
    { id: "tests", kind: "command", gate: "beforePR" },
    { id: "extra", kind: "command", gate: "beforePR", optional: true, paths: ["never/**"] },
  ];
  const policy = {
    items,
    profiles: { light: { skip: ["tests"], add: ["extra"] } },
  } as unknown as ResolvedPolicy;
  const change = { paths: ["config/app.yaml"], lines: 1, baseHighRiskGlobs: [] };
  const added = {
    id: "extra",
    kind: "command",
    gate: "beforePR",
    added: { optional: true, paths: ["never/**"] },
  };
  const fits = applyProfile(policy, LIGHT, change);
  expect(fits).toMatchObject({ ok: true, policy: { items: [{ skipped: BY }, added] } });
  expect(fits).not.toHaveProperty("note");
  for (const broken of [{ paths: null }, { lines: undefined }, { baseHighRiskGlobs: undefined }])
    expect(applyProfile(policy, LIGHT, { ...change, ...broken })).toEqual({
      ok: true,
      policy: { ...policy, items: [items[0], added] } as unknown as ResolvedPolicy,
      note: "Profile light of route config-only skipped no check. The changed files could not be compared with the route.",
    });
});

test("a session follows the profile, and the server accepts what it ran", async () => {
  const repo = await seed({ change: FITS });
  const session = (route?: CloseoutRoute) =>
    createCloseoutSession(repo.dir, {
      policy: async () => workspacePolicyFiles(repo.dir),
      ...(route ? { route } : {}),
    });
  const status = async (route?: CloseoutRoute) => {
    const report = JSON.parse(await session(route).report()) as {
      required: { id: string; status: string }[];
    };
    return Object.fromEntries(report.required.map((item) => [item.id, item.status]));
  };
  expect(await status(LIGHT)).toEqual({
    check: "missing",
    "independent-review": "skipped",
    "security-review": "missing",
    slow: "skipped",
  });
  expect(await status(FULL_PLUS)).toMatchObject({ slow: "skipped", extra: "missing" });
  expect(await status()).toMatchObject({ slow: "missing" });
  await session(FULL_PLUS).runRemaining();
  expect(repo.ran()).toEqual(["extra"]);
});

test("the checks a person is asked about are the ones Closeout judges", async () => {
  const repo = await seed({ change: FITS });
  const { base, head } = repo.input;
  const asked = async (route?: CloseoutRoute) =>
    (await checksForChange({ repo: repo.dir, base, head, route }))?.map((item) => item.id);
  const always = ["check", "independent-review", "security-review", "slow"];
  expect(await asked()).toEqual(always);
  expect(await asked(LIGHT)).toEqual(["check", "security-review"]);
  expect(await asked(FULL_PLUS)).toEqual([
    "check",
    "independent-review",
    "security-review",
    "extra",
  ]);
  expect(await asked({ ...LIGHT, profile: "gone" })).toEqual(always);
  // Why: Nothing in the change matches the check's own paths, and a person must still be asked.
  const added = await checksForChange({ repo: repo.dir, base, head, route: FULL_PLUS });
  expect(added?.find((item) => item.id === "extra")).not.toHaveProperty("paths");
});

test("the test checks a run waits for follow the profile, and a VM fits every optional one", async () => {
  const repo = await seed({
    change: FITS,
    resources: { slow: "{ cpus: 2, memory_gb: 4 }", extra: "{ cpus: 6, memory_gb: 12 }" },
  });
  const { base, head } = repo.input;
  const run = async (route?: CloseoutRoute) =>
    (
      await mainTestChecks(repo.dir, ["config/app.yaml"], base, undefined, { route, base, head })
    )?.map((check) => check.id);
  expect(await run()).toEqual(["slow"]);
  expect(await run(LIGHT)).toEqual([]);
  expect(await run(FULL_PLUS)).toEqual(["extra"]);
  expect((await mainTestChecks(repo.dir))?.map((check) => check.id)).toEqual(["slow", "extra"]);
});

test("the pull request summary states the profile's skips above the other skipped checks", () => {
  const skip = (id: string, kind: string, message: string) => ({
    id,
    kind,
    state: "skipped",
    message,
  });
  const text = formatPullRequestCloseout(
    {
      outcome: "accepted",
      base: "b",
      head: "h",
      fixAttempts: 0,
      evaluations: 1,
      decision: {
        items: [
          skip("independent-review", "review", BY),
          skip("e2e", "verify", BY),
          skip("web", "command", "no changed path matches"),
        ],
      },
    },
    "Risk: normal",
  );
  const line = "Skipped by profile `light` of route `config-only`: `independent-review`, `e2e`.";
  expect(text).toContain(`${line}\n\n<details><summary>1 skipped</summary>`);
});
