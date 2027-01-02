import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { addReview } from "./add-review";
import { decision, fixesLeft, run, validate, type Finding } from "../src/closeout-spec";

const skill = ".agents/skills/review/SKILL.md";
const candidate = { session: "implementer", model: "implementer", provider: "fixture" };
const producer = { session: "reviewer", model: "reviewer", provider: "fixture" };
const finding = (location: string, severity: Finding["severity"] = "P1"): Finding => ({
  location,
  severity,
  explanation: "Observed regression",
  evidence: "Reproduced in fixture",
});

function fixture(
  cap: unknown = 12,
  scope = "task",
  extra: Record<string, unknown> = {},
  setup?: { id: string; run: string; timeout: string },
) {
  const root = mkdtempSync(join(tmpdir(), "paws-review-retry-"));
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  const evidenceDir = join(root, "evidence");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
    }).trim();
  git("init", "--bare", "-b", "main", origin);
  git("clone", origin, repo);
  git("-C", repo, "config", "user.name", "Retry Fixture");
  git("-C", repo, "config", "user.email", "retry@example.invalid");
  git("-C", repo, "config", "commit.gpgsign", "false");
  mkdirSync(join(repo, ".agents/skills/review"), { recursive: true });
  writeFileSync(join(repo, skill), "Review this fixture.");
  const policy = {
    specVersion: "0.1",
    retry: {
      maxFailedAttemptsPerItem: 3,
      scope,
      ...(cap === undefined || cap === "absent" ? {} : { maxFailedReviewAttempts: cap }),
    },
    items: [
      {
        id: "review",
        kind: "review",
        gate: "beforePR",
        skill,
        independence: { differentSession: true, differentModel: true },
        failOn: "P1",
      },
    ],
    ...extra,
  };
  writeFileSync(join(repo, ".agents/closeout.yaml"), JSON.stringify(policy));
  if (setup)
    writeFileSync(join(repo, ".agents/paws.yaml"), JSON.stringify({ version: 1, setup: [setup] }));
  git("-C", repo, "add", ".");
  git("-C", repo, "commit", "-m", "Policy fixture");
  git("-C", repo, "push", "origin", "HEAD:main");
  const base = git("-C", repo, "rev-parse", "HEAD");
  let head = base;
  let calls = 0;
  const input = () => ({
    repo,
    base,
    head,
    evidenceDir,
    task: "stable-task",
    candidate,
    gate: "beforePR" as const,
  });
  return {
    root,
    repo,
    policy,
    input,
    get calls() {
      return calls;
    },
    async review(findings: Finding[], identity = producer) {
      return addReview({
        ...input(),
        itemId: "review",
        reviewer: {
          async review() {
            calls += 1;
            return { producer: identity, findings, artifacts: [] };
          },
        },
      });
    },
    next() {
      writeFileSync(join(repo, "change.txt"), `${head}\n`);
      git("-C", repo, "add", ".");
      git("-C", repo, "commit", "-m", "Next candidate");
      head = git("-C", repo, "rev-parse", "HEAD");
    },
    close() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("review caps validate through the origin loader", async () => {
  for (const cap of [0, 100001, 2, 3.5, null, "12"]) {
    const fx = fixture(cap);
    try {
      expect((await validate(fx.repo)).ok).toBe(false);
    } finally {
      fx.close();
    }
  }
  for (const cap of [3, 100000]) {
    const fx = fixture(cap);
    try {
      expect((await validate(fx.repo)).ok).toBe(true);
    } finally {
      fx.close();
    }
  }
  const fx = fixture();
  try {
    const active = await validate(fx.repo);
    expect(active.ok).toBe(true);
    fx.policy.retry.maxFailedReviewAttempts = 13;
    writeFileSync(join(fx.repo, ".agents/closeout.yaml"), JSON.stringify(fx.policy));
    expect(await validate(fx.repo)).toEqual(active);
  } finally {
    fx.close();
  }
});

test("new findings exceed the ordinary budget across commits and sessions", async () => {
  const fx = fixture();
  try {
    for (let round = 0; round < 5; round += 1) {
      const result = await fx.review([finding(`src/file-${round}.ts`)]);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.record.attempt).toBe(1);
      const observed = await decision(fx.input());
      expect(observed.decision).toBe("rejected");
      expect(observed.items[0]?.state).toBe("failed");
      fx.next();
    }
    expect((await fx.review([])).ok).toBe(true);
    expect((await decision(fx.input())).decision).toBe("accepted");
  } finally {
    fx.close();
  }
});

test("line drift, duplicate keys and nonconsecutive repeats exhaust cumulatively", async () => {
  const fx = fixture();
  try {
    mkdirSync(join(fx.repo, "src"));
    writeFileSync(join(fx.repo, "src/a.ts"), "line\n".repeat(100));
    fx.next();
    for (const locations of [
      ["src/a.ts:12", "src/a.ts:40:7"],
      ["src/b.ts"],
      [" src/a.ts "],
      [],
      ["src/a.ts:99:1"],
    ]) {
      expect((await fx.review(locations.map((location) => finding(location)))).ok).toBe(true);
      fx.next();
    }
    const result = await decision(fx.input());
    expect(result.decision).toBe("blocked");
    expect(result.items[0]?.state).toBe("exhausted");
    expect(result.items[0]?.message).toContain("src/a.ts failed in 3 of 3");
    const calls = fx.calls;
    expect((await fx.review([])).ok).toBe(false);
    expect(fx.calls).toBe(calls);
    expect(
      (await decision({ ...fx.input(), candidate: { ...candidate, session: "new-session" } }))
        .items[0]?.state,
    ).toBe("exhausted");
  } finally {
    fx.close();
  }
});

test("failOn filters keys and clean independence failures spend no budget", async () => {
  const fx = fixture(3);
  try {
    expect((await fx.review([], candidate)).ok).toBe(true);
    expect((await decision(fx.input())).items[0]?.state).toBe("independence");
    expect((await fx.review([finding("src/note.ts", "P2")])).ok).toBe(true);
    for (let round = 0; round < 2; round += 1) {
      expect(
        (
          await fx.review(
            [finding("src/note.ts", "P2"), finding(`src/fail-${round}.ts`)],
            candidate,
          )
        ).ok,
      ).toBe(true);
      expect((await decision(fx.input())).items[0]?.state).toBe("failed");
      fx.next();
    }
    expect((await fx.review([finding("src/last.ts")], candidate)).ok).toBe(true);
    const exhausted = await decision(fx.input());
    expect(exhausted.decision).toBe("blocked");
    expect(exhausted.items[0]?.message).toContain("3 of 3 allowed failed review attempts");
    expect(exhausted.items[0]?.reviewLimit).toBe(3);
    expect((await fx.review([])).ok).toBe(false);
  } finally {
    fx.close();
  }
});

test("distinct keys exhaust at the total cap and concurrent clean intake cannot escape", async () => {
  const fx = fixture(4);
  try {
    for (let round = 0; round < 3; round += 1) {
      expect((await fx.review([finding(`src/${round}.ts`)])).ok).toBe(true);
      fx.next();
    }
    const failing = fx.review([finding("src/last.ts")]);
    const cleanIntake = addReview({
      ...fx.input(),
      itemId: "review",
      reviewer: {
        async review() {
          await failing;
          return { producer, findings: [], artifacts: [] };
        },
      },
    });
    const [last, clean] = await Promise.all([failing, cleanIntake]);
    expect(last.ok).toBe(true);
    expect(clean.ok).toBe(false);
    expect((await decision(fx.input())).items[0]?.message).toContain(
      "4 of 4 allowed failed review attempts",
    );
  } finally {
    fx.close();
  }
});

test("candidate budgets do not follow commits while legacy reviews still exhaust globally", async () => {
  const legacy = fixture("absent", "task");
  try {
    for (let round = 0; round < 3; round += 1) {
      expect((await legacy.review([finding(`src/${round}.ts`)])).ok).toBe(true);
      legacy.next();
    }
    expect((await decision(legacy.input())).items[0]?.state).toBe("exhausted");
  } finally {
    legacy.close();
  }
  const fx = fixture(3, "candidate");
  try {
    for (let round = 0; round < 3; round += 1)
      expect((await fx.review([finding("src/a.ts")])).ok).toBe(true);
    expect((await decision(fx.input())).items[0]?.state).toBe("failed");
    fx.next();
    expect((await decision(fx.input())).items[0]?.state).toBe("stale");
    expect((await fx.review([])).ok).toBe(true);
    expect((await decision(fx.input())).decision).toBe("accepted");
  } finally {
    fx.close();
  }
});

test("commands and setup retain the ordinary limit with progress-aware reviews", async () => {
  for (const kind of ["command", "setup"]) {
    const command = {
      id: "fail",
      exec: [process.execPath, "-e", "process.exit(1)"],
      timeoutSeconds: 10,
    };
    const fx = fixture(
      12,
      "task",
      kind === "setup" ? {} : { items: [{ ...command, kind, gate: "beforePR" }] },
      kind === "setup" ? { id: "fail", run: "exit 1", timeout: "10s" } : undefined,
    );
    try {
      for (let round = 0; round < 3; round += 1) {
        const result = await run({ ...fx.input(), pawsHome: join(fx.root, "paws") });
        expect(result.items.find((item) => item.id === "fail")?.state).toBe(
          kind === "setup" || round === 2 ? "exhausted" : "failed",
        );
        fx.next();
      }
      const before = readFileSync(join(fx.repo, ".agents/closeout.yaml"), "utf8");
      expect((await run({ ...fx.input(), pawsHome: join(fx.root, "paws") })).decision).toBe(
        "blocked",
      );
      expect(readFileSync(join(fx.repo, ".agents/closeout.yaml"), "utf8")).toBe(before);
    } finally {
      fx.close();
    }
  }
});

test("policies without retry default to three failed review attempts", async () => {
  const fx = fixture(12, "task", { retry: undefined });
  try {
    for (let round = 0; round < 3; round += 1) {
      expect((await fx.review([finding("src/same.ts")])).ok).toBe(true);
      expect((await decision(fx.input())).items[0]?.state).toBe(
        round === 2 ? "exhausted" : "failed",
      );
      fx.next();
    }
    expect((await fx.review([])).ok).toBe(false);
    expect((await decision(fx.input())).decision).toBe("blocked");
  } finally {
    fx.close();
  }
});

test("exhausted reviews prevent further setup and command execution", async () => {
  const fx = fixture(12, "task", {}, { id: "prepare", run: "true", timeout: "10s" });
  try {
    for (let round = 0; round < 3; round += 1) {
      expect((await fx.review([finding("src/repeat.ts")])).ok).toBe(true);
      fx.next();
    }
    let executed = false;
    const observed = await run({
      ...fx.input(),
      pawsHome: join(fx.root, "paws"),
      commandRunner: {
        async runLogged() {
          executed = true;
          throw new Error("Exhausted review must prevent commands");
        },
      },
    });
    expect(observed.decision).toBe("blocked");
    expect(observed.items.find((item) => item.id === "review")?.state).toBe("exhausted");
    expect(executed).toBe(false);
  } finally {
    fx.close();
  }
});

test("fixes left follow the latest failed review, not the evidence path order", async () => {
  const across = fixture();
  try {
    const older: string[] = [];
    for (let round = 0; round < 2; round += 1) {
      while (across.input().head < "4") across.next();
      expect((await across.review([finding("src/a.ts")])).ok).toBe(true);
      older.push(across.input().head);
      across.next();
    }
    for (let tries = 0; older.some((head) => across.input().head > head); tries += 1) {
      expect(tries).toBeLessThan(200);
      across.next();
    }
    expect((await across.review([finding("src/b.ts")])).ok).toBe(true);
    expect(await fixesLeft(across.input(), ["review"])).toBe(2);
  } finally {
    across.close();
  }
  const within = fixture();
  try {
    expect((await within.review([finding("src/a.ts")])).ok).toBe(true);
    within.next();
    for (let attempt = 1; attempt < 10; attempt += 1)
      expect((await within.review([finding("src/a.ts")])).ok).toBe(true);
    const last = await within.review([finding("src/b.ts")]);
    expect(last.ok && last.record.attempt).toBe(10);
    expect(await fixesLeft(within.input(), ["review"])).toBe(2);
  } finally {
    within.close();
  }
  const unreviewed = fixture();
  try {
    const older: string[] = [];
    for (let round = 0; round < 2; round += 1) {
      while (unreviewed.input().head >= "c") unreviewed.next();
      expect((await unreviewed.review([finding("src/a.ts")])).ok).toBe(true);
      older.push(unreviewed.input().head);
      unreviewed.next();
    }
    for (let tries = 0; older.some((head) => unreviewed.input().head < head); tries += 1) {
      expect(tries).toBeLessThan(200);
      unreviewed.next();
    }
    expect((await unreviewed.review([finding("src/b.ts")])).ok).toBe(true);
    unreviewed.next();
    expect(await fixesLeft(unreviewed.input(), ["review"])).toBe(1);
  } finally {
    unreviewed.close();
  }
});

test("fixes left count a failed setup step at its own limit", async () => {
  const fx = fixture(12, "task", {}, { id: "install", run: "exit 1", timeout: "10s" });
  try {
    const result = await run({ ...fx.input(), pawsHome: join(fx.root, "paws") });
    expect(result.items.find((item) => item.id === "install")?.state).toBe("exhausted");
    expect(await fixesLeft(fx.input(), ["install"])).toBe(0);
  } finally {
    fx.close();
  }
});
