import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  createCloseoutGate,
  formatPullRequestCloseout,
  formatStoredPullRequestCloseout,
  runCloseoutGate,
} from "../src/closeout";
import {
  createCloseoutSession,
  workspacePolicyFiles,
  type CloseoutRoute,
} from "../src/closeout-spec";
import { routeSkips } from "../src/closeout-spec/evaluate/route";

const exec = promisify(execFile);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const SECURITY: CloseoutRoute = {
  name: "config-only",
  review: "security",
  paths: ["config/**"],
  maxFiles: 2,
  maxLines: 10,
  highRiskGlobs: [],
};
const NONE: CloseoutRoute = { ...SECURITY, review: "none" };

function review(id: string, paths?: string): string[] {
  return [
    `  - id: ${id}`,
    "    kind: review",
    "    gate: beforePR",
    "    skill: .agents/skills/review/SKILL.md",
    ...(paths ? [`    paths: ["${paths}"]`] : []),
    "    independence:",
    "      differentSession: true",
    "      differentModel: true",
    "    failOn: P1",
  ];
}

async function seed(options: {
  change: Record<string, string>;
  securityPaths?: string;
  highRisk?: string;
}) {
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
      ...review("security-review", options.securityPaths),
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
  return { dir, root, input, reviewed: () => [...reviewed].sort() };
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
    (result.decision?.items ?? [])
      .filter((item) => item.kind === "review")
      .map((item) => [item.id, `${item.state}: ${item.message}`]),
  );
}

const FITS = { "config/app.yaml": "a: 1\n" };

test("a fitting security route skips the independent review while the security review runs", async () => {
  const repo = await seed({ change: FITS });
  const result = await runCloseoutGate({ ...repo.input, route: SECURITY });
  expect(result.outcome).toBe("accepted");
  expect(repo.reviewed()).toEqual(["security-review"]);
  expect(rows(result)["independent-review"]).toBe("skipped: skipped by route config-only");
  const verdict = JSON.parse(
    readFileSync(path.join(repo.input.reportDir, "closeout-verdict.json"), "utf8"),
  ) as { notes?: string[] };
  expect(verdict.notes).toEqual(["Independent review skipped by route `config-only`."]);
  const { worktree, taskId, base, head, ...options } = repo.input;
  const decided = await createCloseoutGate(options).decide({
    worktree,
    taskId,
    baseSha: base,
    headSha: head,
    route: SECURITY,
  });
  expect(decided.decision).toBe("accepted");
  expect(formatStoredPullRequestCloseout(decided.summary, "Risk: normal")).toContain(
    "Independent review skipped by route `config-only`.",
  );
});

test("without a route both reviews run", async () => {
  const repo = await seed({ change: FITS });
  const result = await runCloseoutGate(repo.input);
  expect(result.outcome).toBe("accepted");
  expect(repo.reviewed()).toEqual(["independent-review", "security-review"]);
});

test("a security route keeps the independent review when the security review is skipped by its paths", async () => {
  const repo = await seed({ change: FITS, securityPaths: "src/auth/**" });
  const result = await runCloseoutGate({ ...repo.input, route: SECURITY });
  expect(repo.reviewed()).toEqual(["independent-review"]);
  expect(rows(result)["security-review"]).toBe("skipped: no changed path matches");
});

for (const [name, change, highRisk] of [
  ["over maxLines", { "config/app.yaml": "x\n".repeat(11) }, undefined],
  ["over maxFiles", { "config/a.yaml": "a\n", "config/b.yaml": "b\n", "config/c.yaml": "c\n" }],
  ["a path outside the route", { "config/app.yaml": "a\n", "src/app.ts": "a\n" }],
  ["a path in .paws/high-risk-paths at the base", FITS, "config/app.yaml"],
] as const) {
  for (const route of [SECURITY, NONE]) {
    test(`${name} runs every review for review: ${route.review}`, async () => {
      const repo = await seed({ change, ...(highRisk ? { highRisk } : {}) });
      await runCloseoutGate({ ...repo.input, route });
      expect(repo.reviewed()).toEqual(["independent-review", "security-review"]);
    });
  }
}

test("a fitting none route runs no review and passes on the checks alone", async () => {
  const repo = await seed({ change: FITS, securityPaths: "src/auth/**" });
  const result = await runCloseoutGate({ ...repo.input, route: NONE });
  expect(result.outcome).toBe("accepted");
  expect(repo.reviewed()).toEqual([]);
  expect(rows(result)).toEqual({
    "independent-review": "skipped: skipped by route `config-only` (review: none)",
    "security-review": "skipped: no changed path matches",
  });
});

test("a none route skips every review that would run", async () => {
  const repo = await seed({ change: FITS });
  const result = await runCloseoutGate({ ...repo.input, route: NONE });
  expect(result.outcome).toBe("accepted");
  expect(repo.reviewed()).toEqual([]);
  expect(rows(result)["security-review"]).toBe(
    "skipped: skipped by route `config-only` (review: none)",
  );
});

test("unreadable changed paths, lines or base globs skip nothing", () => {
  const items = [
    { id: "independent-review", kind: "review", gate: "beforePR" as const },
    { id: "security-review", kind: "review", gate: "beforePR" as const },
  ];
  const change = { paths: ["config/app.yaml"], lines: 1, baseHighRiskGlobs: [] };
  expect([...routeSkips(SECURITY, items, "beforePR", change).keys()]).toEqual([
    "independent-review",
  ]);
  for (const broken of [{ paths: null }, { lines: undefined }, { baseHighRiskGlobs: undefined }])
    expect(routeSkips(SECURITY, items, "beforePR", { ...change, ...broken }).size).toBe(0);
  expect(routeSkips(SECURITY, items.slice(1), "beforePR", change).size).toBe(0);
});

test("a routed session lists the independent review as skipped", async () => {
  const repo = await seed({ change: FITS });
  const status = async (route?: CloseoutRoute) => {
    const session = createCloseoutSession(repo.dir, {
      policy: async () => workspacePolicyFiles(repo.dir),
      ...(route ? { route } : {}),
    });
    const report = JSON.parse(await session.report()) as {
      required: { id: string; status: string }[];
    };
    return Object.fromEntries(report.required.map((item) => [item.id, item.status]));
  };
  expect(await status(SECURITY)).toMatchObject({
    "independent-review": "skipped",
    "security-review": "missing",
  });
  expect(await status()).toMatchObject({
    "independent-review": "missing",
    "security-review": "missing",
  });
});

test("the pull request summary states the route skip above the skipped checks", () => {
  const text = formatPullRequestCloseout(
    {
      outcome: "accepted",
      base: "b",
      head: "h",
      fixAttempts: 0,
      evaluations: 1,
      decision: {
        items: [
          {
            id: "independent-review",
            kind: "review",
            state: "skipped",
            message: "skipped by route config-only",
          },
          { id: "web", kind: "command", state: "skipped", message: "no changed path matches" },
        ],
      },
    },
    "Risk: normal",
  );
  const line = "Independent review skipped by route `config-only`.";
  expect(text).toContain(`${line}\n\n<details><summary>1 skipped</summary>`);
});
