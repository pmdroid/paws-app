import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitFor } from "../../test/wait-for";
import { RunnerEventSchema } from "../runner-protocol";
import { run as runChecks, workspacePolicyFiles } from "./facade";
import { createCloseoutSession, type CloseoutFocus, type CloseoutSessionEvent } from "./session";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Report = {
  required: { id: string; status: string; result?: { head: string } }[];
  pending: string[];
};

function git(root: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

function write(root: string, path: string, text: string): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "paws-session-paths-"));
  roots.push(root);
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  write(root, "package.json", "{}\n");
  write(root, "services/a/main.ts", "a\n");
  write(root, "services/b/main.ts", "b\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "init"]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return root;
}

function policy(root: string, extra: string[] = []): void {
  write(
    root,
    ".agents/closeout.yaml",
    [
      'specVersion: "0.1"',
      "setup:",
      "  - id: install",
      '    exec: ["true"]',
      "    timeoutSeconds: 30",
      '    paths: ["bun.lock", "package.json"]',
      "items:",
      check("a-test", "services/a/**"),
      check("b-test", "services/b/**"),
      check("all"),
      ...extra,
    ].join("\n") + "\n",
  );
}

function check(id: string, pattern?: string): string {
  return [
    `  - id: ${id}`,
    "    kind: command",
    "    gate: beforePR",
    '    exec: ["true"]',
    "    timeoutSeconds: 30",
    ...(pattern === undefined ? [] : [`    paths: [${JSON.stringify(pattern)}]`]),
  ].join("\n");
}

async function statuses(session: ReturnType<typeof createCloseoutSession>) {
  const report = JSON.parse(await session.report()) as Report;
  return Object.fromEntries(report.required.map((item) => [item.id, item.status]));
}

async function passedSession(root: string) {
  const session = createCloseoutSession(root, { policy: async () => workspacePolicyFiles(root) });
  write(root, "package.json", '{"name":"x"}\n');
  write(root, "services/a/main.ts", "a1\n");
  write(root, "services/b/main.ts", "b1\n");
  for (const id of ["install", "a-test", "b-test", "all"]) {
    expect(await session.run(id)).toBe(`${id} passed.`);
  }
  expect(await statuses(session)).toEqual({
    install: "passed",
    "a-test": "passed",
    "b-test": "passed",
    all: "passed",
  });
  return session;
}

test("an edit keeps a passed check whose paths cover none of the edited files", async () => {
  const root = repo();
  policy(root);
  const session = await passedSession(root);

  write(root, "services/b/main.ts", "b2\n");
  expect(await statuses(session)).toEqual({
    install: "passed",
    "a-test": "passed",
    "b-test": "stale",
    all: "stale",
  });

  write(root, "services/a/main.ts", "a2\n");
  expect((await statuses(session))["a-test"]).toBe("stale");
});

test("a commit that keeps the covered files keeps the check passed", async () => {
  const root = repo();
  policy(root);
  const session = await passedSession(root);

  git(root, ["add", "."]);
  git(root, ["commit", "-m", "work"]);
  expect(await statuses(session)).toEqual({
    install: "passed",
    "a-test": "passed",
    "b-test": "passed",
    all: "stale",
  });
});

test.each(["unrelated", "covered", "unscoped", "policy", "dirty pass", "dirty head"] as const)(
  "reports clean retained passes at the final head after %s changes",
  async (change) => {
    const root = repo();
    const policyText = [
      'specVersion: "0.1"',
      "setup:",
      '  - { id: install, exec: ["true"], timeoutSeconds: 30' +
        (change === "unscoped" ? " }" : ", paths: [package.json] }"),
      "items:",
      check("a-test", "services/a/**"),
    ].join("\n");
    write(root, ".agents/closeout.yaml", policyText);
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "policy"]);
    git(root, ["remote", "add", "origin", "."]);
    git(root, ["fetch", "origin", "main"]);
    git(root, ["switch", "-c", "work"]);
    const base = git(root, ["rev-parse", "HEAD"]);
    write(root, "package.json", '{"name":"x"}\n');
    write(root, "services/a/main.ts", "a1\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "work"]);
    if (change === "dirty pass") write(root, "src/a.ts", "a\n");
    const events: CloseoutSessionEvent[] = [];
    const session = createCloseoutSession(root, {
      policy: async () => workspacePolicyFiles(root),
      onProgress: (event) => events.push(event),
    });
    expect(await session.run("a-test")).toBe("a-test passed.");

    write(root, "src/a.ts", "a\n");
    if (change === "covered") write(root, "package.json", '{"name":"y"}\n');
    if (change === "policy")
      write(root, ".agents/closeout.yaml", policyText + "\n" + check("b-test", "b/**"));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "follow-up"]);
    const head = git(root, ["rev-parse", "HEAD"]);
    if (change === "dirty head") write(root, "src/a.ts", "dirty\n");
    if (change === "unrelated") {
      for (const report of [await session.recorded(), await session.runRemaining()]) {
        const { required, pending } = JSON.parse(report!) as Report;
        expect(pending).toEqual([]);
        expect(required.map(({ id, result }) => [id, result?.head])).toEqual([
          ["install", head],
          ["a-test", head],
        ]);
      }
    }
    const report = JSON.parse(await session.report({ finish: true })) as Report;
    const passes = events.flatMap((progress) =>
      progress.type === "finished" && progress.state === "passed" && progress.head === head
        ? [
            {
              ...progress,
              at: Date.now(),
              base: progress.base!,
              policyDigest: progress.policyDigest!,
            },
          ]
        : [],
    );
    if (change === "covered" || change === "unscoped" || change === "policy") {
      expect(report.pending).toContain("install");
      expect(passes.map(({ id }) => id)).not.toContain("install");
      return;
    }
    if (change !== "unrelated") {
      expect(passes).toEqual([]);
      return;
    }
    for (const { at: _at, ...progress } of passes)
      RunnerEventSchema.parse({ type: "closeout", progress });
    expect(passes.map(({ id }) => id)).toEqual(["install", "a-test"]);
    expect(passes.every(({ clean }) => clean)).toBe(true);
    const result = await runChecks({
      repo: root,
      base,
      head,
      gate: "beforePR",
      pawsHome: root,
      candidate: { session: "impl", model: "model", provider: "provider" },
      fromTurn: passes,
      commandRunner: {
        async runLogged({ itemId }) {
          throw new Error(`Unexpected rerun of ${itemId}`);
        },
      },
    });
    expect(result.decision, JSON.stringify(result.items)).toBe("accepted");
    expect(result.items).toHaveLength(2);
    for (const { message } of result.items) expect(message).toContain("passed in the agent's turn");
    expect(events.filter(({ type }) => type === "started")).toHaveLength(2);
  },
);

test("install goes stale when package.json changes", async () => {
  const root = repo();
  policy(root);
  const session = await passedSession(root);

  write(root, "package.json", '{"name":"y"}\n');
  expect(await statuses(session)).toEqual({
    install: "stale",
    "a-test": "passed",
    "b-test": "passed",
    all: "stale",
  });
});

test("a new policy digest makes every check stale", async () => {
  const root = repo();
  policy(root);
  const session = await passedSession(root);

  policy(root, [check("docs", "docs/**")]);
  expect(await statuses(session)).toEqual({
    install: "stale",
    "a-test": "stale",
    "b-test": "stale",
    all: "stale",
  });
});

test("reverting an edit to the passed content leaves the check passed", async () => {
  const root = repo();
  policy(root);
  const session = await passedSession(root);

  write(root, "services/a/main.ts", "a2\n");
  expect((await statuses(session))["a-test"]).toBe("stale");
  write(root, "services/a/main.ts", "a1\n");
  expect((await statuses(session))["a-test"]).toBe("passed");
});

test("deleting a covered file makes the check stale", async () => {
  const root = repo();
  policy(root);
  const session = await passedSession(root);

  rmSync(join(root, "services/a/main.ts"));
  const now = await statuses(session);
  expect(now["a-test"]).toBe("stale");
  expect(now["b-test"]).toBe("passed");
});

function lintPolicy(root: string): void {
  write(
    root,
    ".agents/closeout.yaml",
    [
      'specVersion: "0.1"',
      "setup:",
      "  - id: install",
      '    exec: ["sh", "-c", "test ! -e setup-broken"]',
      "    timeoutSeconds: 30",
      "items:",
      "  - id: lint",
      "    kind: command",
      "    gate: beforePR",
      '    exec: ["sh", "-c", "echo lint says no; test ! -e broken"]',
      "    timeoutSeconds: 30",
      check("test"),
    ].join("\n") + "\n",
  );
}

async function attempts(session: ReturnType<typeof createCloseoutSession>, id: string) {
  const report = JSON.parse(await session.report()) as {
    required: { id: string; failed_attempts: number }[];
  };
  return report.required.find((item) => item.id === id)?.failed_attempts;
}

function failingLint() {
  const root = repo();
  lintPolicy(root);
  write(root, "broken", "1\n");
  const session = createCloseoutSession(root, { policy: async () => workspacePolicyFiles(root) });
  return { root, session };
}

test("a check that failed on the unchanged workspace is not run again for another check", async () => {
  const { session } = failingLint();
  expect(await session.run("lint")).toStartWith("lint failed (exit 1).");
  for (let index = 0; index < 3; index += 1) {
    const answer = await session.run("test");
    expect(answer).toStartWith("test not run: fix lint first.\nlint failed (exit 1).");
    expect(answer).toContain("lint says no");
  }
  expect(await attempts(session, "lint")).toBe(1);
  expect(await attempts(session, "test")).toBe(0);
});

test("checks asked for at the same time do not count another failed attempt", async () => {
  const { session } = failingLint();
  await session.run("lint");
  const answers = await Promise.all([session.run("test"), session.run("test")]);
  for (const answer of answers) expect(answer).toStartWith("test not run: fix lint first.");
  expect(await attempts(session, "lint")).toBe(1);
});

test("an edit that changes the fingerprint runs the failed check again", async () => {
  const { root, session } = failingLint();
  await session.run("lint");
  write(root, "broken", "2\n");
  expect(await session.run("test")).toStartWith("test not run: fix lint first.");
  expect(await attempts(session, "lint")).toBe(2);
  rmSync(join(root, "broken"));
  expect(await session.run("test")).toBe("test passed.");
});

test("asking for the failed check itself counts each attempt", async () => {
  const { session } = failingLint();
  for (let index = 0; index < 3; index += 1) await session.run("lint");
  expect(await attempts(session, "lint")).toBe(3);
  expect(await session.run("lint")).toBe(
    "Check lint is exhausted. Stop retrying and report the blocker.",
  );
});

test("a setup check that failed on the unchanged workspace is not run again", async () => {
  const root = repo();
  lintPolicy(root);
  write(root, "setup-broken", "1\n");
  const session = createCloseoutSession(root, { policy: async () => workspacePolicyFiles(root) });
  expect(await session.run("install")).toStartWith("install failed (exit 1).");
  expect(await session.run("test")).toStartWith("test not run: fix install first.\ninstall failed");
  expect(await session.run("lint")).toStartWith("lint not run: fix install first.");
  expect(await attempts(session, "install")).toBe(1);
  write(root, "setup-broken", "2\n");
  expect(await session.run("test")).toStartWith("install failed (exit 1).");
  expect(await attempts(session, "install")).toBe(2);
});

function sincePolicy(root: string): string {
  write(
    root,
    ".agents/closeout.yaml",
    [
      'specVersion: "0.1"',
      "items:",
      "  - id: test",
      "    kind: command",
      "    gate: beforePR",
      '    exec: ["true", "all"]',
      '    since: ["true", "--since", "{since}"]',
      "    timeoutSeconds: 30",
      check("lint"),
    ].join("\n") + "\n",
  );
  const files = workspacePolicyFiles(root);
  if (!files.ok || files.absent) throw new Error("policy did not load");
  return files.digest;
}

async function ranArgv(root: string, focus: CloseoutFocus): Promise<Record<string, string[]>> {
  const ran: string[][] = [];
  const session = createCloseoutSession(root, {
    policy: async () => workspacePolicyFiles(root),
    allowCommand: (argv) => void ran.push([...argv]),
    focus,
  });
  expect(await session.run("test")).toBe("test passed.");
  expect(await session.run("lint")).toBe("lint passed.");
  return { test: ran[0]!, lint: ran[1]! };
}

test("a focus with since runs the listed check's since argv when the digest matches", async () => {
  const root = repo();
  const digest = sincePolicy(root);
  const head = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).stdout.trim();
  const focus = { scope: "failed" as const, head, policyDigest: digest, passed: [] };
  expect(await ranArgv(root, { ...focus, since: ["test", "lint"] })).toEqual({
    test: ["true", "--since", head],
    lint: ["true"],
  });
  expect(await ranArgv(root, { ...focus, policyDigest: "other", since: ["test"] })).toEqual({
    test: ["true", "all"],
    lint: ["true"],
  });
  expect(await ranArgv(root, { ...focus, head: "main", since: ["test"] })).toEqual({
    test: ["true", "all"],
    lint: ["true"],
  });
  expect(await ranArgv(root, focus)).toEqual({ test: ["true", "all"], lint: ["true"] });
});

test("an exhausted setup step defers the checks that wait on it", async () => {
  const root = repo();
  lintPolicy(root);
  write(root, "setup-broken", "1\n");
  const session = createCloseoutSession(root, { policy: async () => workspacePolicyFiles(root) });
  await session.run("install");
  write(root, "setup-broken", "2\n");
  await session.run("install");
  const report = JSON.parse(await session.report()) as Report;
  expect(Object.fromEntries(report.required.map((item) => [item.id, item.status]))).toEqual({
    install: "exhausted",
    lint: "deferred",
    test: "deferred",
  });
  expect(report.pending).toEqual([]);
});

test("a test plan problem fails the check without running the unselected command", async () => {
  const root = repo();
  write(
    root,
    ".agents/closeout.yaml",
    [
      'specVersion: "0.1"',
      "items:",
      "  - id: test",
      "    kind: command",
      "    gate: beforePR",
      '    exec: ["bun", "test"]',
      "    select:",
      "      runner: bun",
      "      always: [test/gone.test.ts]",
      "    timeoutSeconds: 30",
    ].join("\n") + "\n",
  );
  const session = createCloseoutSession(root, { policy: async () => workspacePolicyFiles(root) });
  const answer = await session.run("test");
  expect(answer).toContain("select.always names test/gone.test.ts");
  const report = JSON.parse(await session.report()) as {
    required: { result: { stdout: string; stderr: string; timedOut: boolean } }[];
  };
  const { result } = report.required[0]!;
  expect(result).toMatchObject({ stdout: "", stderr: "", timedOut: false, exitCode: 1 });
});

test("a check with dir runs in that directory, and a missing dir fails without running", async () => {
  const root = repo();
  const inDir = (id: string, dir: string) =>
    check(id).replace('["true"]', '["sh", "-c", "test -f main.ts && touch ran"]') +
    `\n    dir: ${dir}`;
  write(
    root,
    ".agents/closeout.yaml",
    ['specVersion: "0.1"', "items:", inDir("a", "services/a"), inDir("c", "services/c")].join(
      "\n",
    ) + "\n",
  );
  const session = createCloseoutSession(root, { policy: async () => workspacePolicyFiles(root) });
  expect(await session.run("a")).toBe("a passed.");
  expect(existsSync(join(root, "services/a/ran"))).toBe(true);
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  const answer = await session.run("c");
  expect(answer).toContain(`dir services/c does not exist at ${head.stdout.trim()}`);
  expect(existsSync(join(root, "ran"))).toBe(false);
});

test("trimming a long report keeps the recorded output for the next report", async () => {
  const root = repo();
  const loud = (id: string) =>
    [
      `  - id: ${id}`,
      "    kind: command",
      "    gate: beforePR",
      `    exec: ["sh", "-c", "head -c 30000 /dev/zero | tr '\\\\0' x"]`,
      "    timeoutSeconds: 30",
      `    paths: ["services/${id}/**"]`,
    ].join("\n");
  write(
    root,
    ".agents/closeout.yaml",
    ['specVersion: "0.1"', "items:", loud("a"), loud("b"), loud("c")].join("\n") + "\n",
  );
  for (const id of ["a", "b", "c"]) write(root, `services/${id}/main.ts`, `${id}1\n`);
  const session = createCloseoutSession(root, { policy: async () => workspacePolicyFiles(root) });
  for (const id of ["a", "b", "c"]) expect(await session.run(id)).toBe(`${id} passed.`);
  type Long = { required: { id: string; result?: { stdout: string; truncated: boolean } }[] };
  const long = JSON.parse(await session.report()) as Long;
  expect(long.required.some((item) => (item.result?.stdout.length ?? 0) < 24_000)).toBe(true);
  write(root, "services/c/main.ts", "c2\n");
  const short = JSON.parse(await session.report()) as Long;
  const stdout = Object.fromEntries(
    short.required.map((item) => [item.id, item.result?.stdout.length]),
  );
  expect(stdout).toEqual({ a: 24_000, b: 24_000, c: undefined });
});

test("the runner finishes a parallel check after its peer fails", async () => {
  const root = repo();
  const signals = mkdtempSync(join(tmpdir(), "paws-parallel-signals-"));
  roots.push(signals);
  const signalFile = (name: string) => join(signals, name);
  const command = (id: string, exitCode: number) =>
    [
      `touch "${signalFile(id)}"`,
      `while [ ! -f "${signalFile(`release-${id}`)}" ]; do sleep 0.01; done`,
      `exit ${exitCode}`,
    ].join("; ");
  write(
    root,
    ".agents/closeout.yaml",
    [
      'specVersion: "0.1"',
      "items:",
      ...["lint", "format"].flatMap((id) => [
        `  - id: ${id}`,
        "    kind: command",
        "    gate: beforePR",
        "    parallel: true",
        `    exec: ["sh", "-c", ${JSON.stringify(command(id, id === "lint" ? 1 : 0))}]`,
        "    timeoutSeconds: 10",
      ]),
    ].join("\n"),
  );
  const events: string[] = [];
  const session = createCloseoutSession(root, {
    policy: async () => workspacePolicyFiles(root),
    onProgress(event) {
      if (event.type === "finished") events.push(`${event.id} ${event.state}`);
    },
  });
  const run = session.runRemaining();
  try {
    await waitFor(() => existsSync(signalFile("lint")) && existsSync(signalFile("format")));
    writeFileSync(signalFile("release-lint"), "");
    await waitFor(() => events.includes("lint failed"));
  } finally {
    writeFileSync(signalFile("release-lint"), "");
    writeFileSync(signalFile("release-format"), "");
    await run;
  }
  expect(events).toEqual(["lint failed", "format passed"]);
});

test("the runner runs an applicable setup step even when no command matches the change", async () => {
  const root = repo();
  write(
    root,
    ".agents/closeout.yaml",
    [
      'specVersion: "0.1"',
      "setup:",
      "  - id: install",
      '    exec: ["true"]',
      "    timeoutSeconds: 30",
      "items:",
      check("a-test", "services/a/**"),
    ].join("\n") + "\n",
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "policy"]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  write(root, "services/b/main.ts", "b1\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "work"]);
  const session = createCloseoutSession(root, { policy: async () => workspacePolicyFiles(root) });
  const report = JSON.parse(await session.runRemaining()) as Report;
  expect(report.required.find((item) => item.id === "install")?.status).toBe("passed");
});

test("a verify stage is listed for Closeout but the implementer cannot run it or see its configuration", async () => {
  const root = repo();
  policy(root, [
    "  - id: user-flow",
    "    kind: browser-check",
    "    gate: beforePR",
    "    config: {scenario: private-scenario}",
  ]);
  const session = createCloseoutSession(root, { policy: async () => workspacePolicyFiles(root) });
  const listed = await session.report();
  const report = JSON.parse(listed) as Report;
  expect(report.required.find((entry) => entry.id === "user-flow")).toMatchObject({
    kind: "verify",
    status: "pending",
    holds_turn: false,
  });
  expect(report.pending).not.toContain("user-flow");
  expect(listed).not.toContain("private-scenario");
  expect(await session.run("user-flow")).toBe("Closeout runs browser-check after this turn.");
});
