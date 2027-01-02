import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RunnerRequestError } from "../src/runner-daemon";
import { openRunnerRuntime } from "../src/runner-runtime";
import type { RunnerCommand, RunnerResult, RunPublication } from "../src/runner-protocol";
import { acceptedBundles, publishingTo } from "./run-bundle-fake";
import { commitRejection } from "./commit-rejection";
import { waitFor } from "./wait-for";

const BRANCH = "refs/heads/paws/fixture";
type Step = "upload" | "finish" | "publication";

function git(args: string[], cwd: string) {
  const child = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim();
}

async function fixture({
  moved,
  settle,
  refuse,
}: {
  moved?: { file: string; content: string };
  settle?: (attempt: number) => RunPublication | undefined;
  refuse?: (step: Step) => RunnerRequestError | undefined;
}) {
  const root = mkdtempSync(join(tmpdir(), "paws-runtime-hand-over-"));
  const now = Date.now();
  let clock = 0;
  const source = join(root, "source");
  mkdirSync(source);
  git(["init", "-q", "-b", "main"], source);
  writeFileSync(join(source, "file.txt"), "base\n");
  git(["add", "."], source);
  git(["commit", "-q", "-m", "base"], source);
  const baseSha = git(["rev-parse", "HEAD"], source);
  git(["clone", "-q", "--bare", source, join(root, "origin.git")], root);
  let movedSha: string | null = null;
  if (moved) {
    const other = join(root, "other");
    git(["clone", "-q", join(root, "origin.git"), other], root);
    writeFileSync(join(other, moved.file), moved.content);
    git(["add", "."], other);
    git(["commit", "-q", "-m", "moved"], other);
    git(["push", "-q", "origin", "HEAD:refs/heads/paws/fixture"], other);
    movedSha = git(["rev-parse", "HEAD"], other);
  }
  writeFileSync(join(source, "file.txt"), "candidate\n");
  git(["commit", "-q", "-am", "candidate"], source);
  const candidateSha = git(["rev-parse", "HEAD"], source);
  git(["bundle", "create", "-q", join(root, "candidate.bundle"), `${baseSha}..HEAD`], source);
  const spool = {
    root: join(root, "spool"),
    runnerUid: process.getuid!(),
  };
  const results = {
    root: join(root, "results"),
    runnerUid: process.getuid!(),
  };
  for (const directory of [spool.root, results.root]) {
    mkdirSync(directory);
    chmodSync(directory, 0o700);
  }
  const command: RunnerCommand = {
    id: "command",
    type: "run",
    runnerId: "runner",
    workspaceId: "workspace",
    runId: "run",
    itemId: "item",
    generation: 1,
    issuedAt: now,
    expiresAt: now + 3_600_000,
    repository: { id: "fixture/repository", baseSha },
    profile: { agent: "claude", model: null },
    prompt: "Implement the assigned issue",
  };
  const paired = {
    phase: "paired" as const,
    runnerId: "runner",
    workspaceId: "workspace",
    fingerprint: "fixture",
    expiresAt: now + 3_600_000,
  };
  let pending: RunnerCommand[] = [command];
  let execution = "";
  const posted: RunnerResult[] = [];
  const handedOver: { at: number; sequence: number; sha: string }[] = [];
  const network: { operation: string; token: string | null; remoteUrl: string }[] = [];
  let answers = 0;
  const publish = publishingTo(join(root, "origin.git"), BRANCH);
  const bundles = acceptedBundles(
    (finish, bundle, owner) => settle?.(++answers) ?? publish(finish, bundle, owner),
  );
  const reach = (step: Step) => {
    const refused = refuse?.(step);
    if (refused) throw refused;
  };
  const runtime = await openRunnerRuntime({
    root,
    spool,
    results,
    repositoryRoot: join(root, "repositories"),
    home: root,
    now: () => now,
    monotonic: () => clock,
    onError: () => {},
    async networkGit({ operation, token, remoteUrl, dest, cwd }) {
      network.push({ operation, token, remoteUrl });
      if (operation === "clone")
        git(["clone", "-q", "--bare", join(root, "origin.git"), dest!], cwd);
      else git(["fetch", "-q", join(root, "origin.git"), "+refs/heads/*:refs/heads/*"], dest!);
    },
    broker: {
      async start(id) {
        execution = id;
        const directory = join(results.root, id);
        mkdirSync(directory);
        chmodSync(directory, 0o700);
        writeFileSync(join(directory, "events.jsonl"), "");
        chmodSync(join(directory, "events.jsonl"), 0o600);
        return { alreadyAdmitted: false };
      },
      async stop() {},
      alive: () => true,
    },
    daemon: {
      ...bundles,
      async uploadBundle(owner, chunk) {
        reach("upload");
        return bundles.uploadBundle(owner, chunk);
      },
      async finishBundle(owner, finish) {
        reach("finish");
        handedOver.push({ at: clock, sequence: finish.sequence, sha: finish.candidateSha });
        return bundles.finishBundle(owner, finish);
      },
      async bundlePublication(owner, id) {
        reach("publication");
        return bundles.bundlePublication(owner, id);
      },
      status: () => paired,
      async heartbeat() {
        return { leases: [{ runId: "run", generation: 1, expiresAt: now + 60_000 }], fenced: [] };
      },
      async pollCommands() {
        return { commands: pending, rejected: [] };
      },
      pendingCommands: () => pending,
      async acknowledgeCommand(id) {
        pending = pending.filter((entry) => entry.id !== id);
      },
      async issueRunGrant() {
        return { token: "token", expiresAt: now + 3_600_000 };
      },
      async sendEvent() {
        return { duplicate: false };
      },
      async answers() {
        return { answers: [] };
      },
      async postResult(_runId, _generation, result) {
        posted.push(result);
        return { duplicate: false };
      },
      async uploadArtifact() {
        return { ok: true };
      },
      async uploadTranscript(_runId, chunk) {
        return { offset: chunk.offset, duplicate: false };
      },
      async finishTranscript() {
        return { uri: "transcript" };
      },
    },
  });
  const tick = () => runtime.tick().catch(() => {});
  const started = () => execution !== "";
  await waitFor(
    async () => {
      await tick();
      return started();
    },
    { what: "the run starts" },
  );
  const directory = join(results.root, execution);
  copyFileSync(join(root, "candidate.bundle"), join(directory, "candidate.bundle"));
  chmodSync(join(directory, "candidate.bundle"), 0o600);
  writeFileSync(
    join(directory, "result.json"),
    JSON.stringify({
      executionId: execution,
      commandId: command.id,
      run: {
        role: "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
      },
      candidateSha,
    }),
  );
  chmodSync(join(directory, "result.json"), 0o600);
  return {
    posted,
    handedOver,
    network,
    answers: () => answers,
    candidateSha,
    movedSha,
    remoteBranch: () => git(["rev-parse", BRANCH], join(root, "origin.git")),
    remoteGit: (args: string[]) => git(args, join(root, "origin.git")),
    async run(minutes: number) {
      for (let step = 0; step <= minutes * 2; step++) {
        for (let index = 0; index < 5; index++) {
          await tick();
          await new Promise((resolve) => setImmediate(resolve));
        }
        clock += 30_000;
      }
    },
    untilPosted: () =>
      waitFor(
        async () => {
          await tick();
          return posted.length > 0;
        },
        { what: "the result is posted", timeoutMs: 20_000 },
      ),
    async cleanup() {
      await runtime.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function runs(
  name: string,
  options: Parameters<typeof fixture>[0],
  body: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  test.skipIf(process.platform !== "linux" || process.getuid!() === 0 || process.getgid!() === 0)(
    name,
    async () => {
      const f = await fixture(options);
      try {
        await body(f);
      } finally {
        await f.cleanup();
      }
    },
    30_000,
  );
}

runs("a finished turn hands its commits to Paws and never talks to a host", {}, async (f) => {
  await f.untilPosted();
  expect(f.posted[0]).toMatchObject({ stopReason: "end_turn", candidateSha: f.candidateSha });
  expect(f.remoteBranch()).toBe(f.candidateSha);
  expect(f.network.length).toBeGreaterThan(0);
  const relay = "https://github.com/fixture/repository.git";
  for (const call of f.network) expect(call).toMatchObject({ token: null, remoteUrl: relay });
});

const { message, attribution } = commitRejection("author", "a".repeat(40));
const WRONG_AUTHOR = { state: "refused", reason: "wrong_author", message, attribution } as const;

runs(
  "commits that Paws refuses are handed over once, and the result says why",
  { settle: () => WRONG_AUTHOR },
  async (f) => {
    await f.untilPosted();
    await f.run(2);
    expect(f.handedOver.map(({ sequence }) => sequence)).toEqual([0]);
    expect(f.posted).toHaveLength(1);
    expect(f.posted[0]!.stopReason).toBe("error");
    expect(f.posted[0]!.errorMessage).toContain(
      "Paws refused to publish the candidate: Candidate attribution rejected",
    );
    expect(f.posted[0]!.attribution).toEqual(attribution);
    expect(f.posted[0]!.candidateSha).toBeUndefined();
  },
);

runs(
  "the runner waits while Paws publishes",
  { settle: (attempt) => (attempt < 3 ? { state: "waiting" } : undefined) },
  async (f) => {
    await f.untilPosted();
    expect(f.answers()).toBe(3);
    expect(f.handedOver).toHaveLength(1);
    expect(f.posted[0]!.candidateSha).toBe(f.candidateSha);
  },
);

for (const step of ["upload", "finish", "publication"] as const) {
  let outage = true;
  runs(
    `a turn finished while Paws fails its ${step} keeps its commits until Paws is back`,
    {
      refuse: (at) =>
        outage && at === step ? new RunnerRequestError(503, "POST", step, 1) : undefined,
    },
    async (f) => {
      await f.run(20);
      expect(f.posted).toEqual([]);
      outage = false;
      await f.run(2);
      await f.untilPosted();
      expect(f.posted).toHaveLength(1);
      expect(f.handedOver).toHaveLength(1);
      expect(f.posted[0]!.candidateSha).toBe(f.candidateSha);
      expect(f.remoteBranch()).toBe(f.candidateSha);
    },
  );
}

runs(
  "a turn whose branch moved is rebased onto it and handed over again",
  { moved: { file: "other.txt", content: "moved\n" } },
  async (f) => {
    await f.untilPosted();
    expect(f.posted).toHaveLength(1);
    const [result] = f.posted;
    expect(result!.stopReason).toBe("end_turn");
    const head = f.remoteBranch();
    expect(result!.candidateSha).toBe(head);
    expect(f.handedOver.map(({ sequence, sha }) => [sequence, sha])).toEqual([
      [0, f.candidateSha],
      [1, head],
    ]);
    expect(f.remoteGit(["rev-parse", `${head}^`])).toBe(f.movedSha!);
    expect(f.remoteGit(["show", "-s", "--format=%s%n%an <%ae>%n%cn", head])).toBe(
      "candidate\nFixture <fixture@example.invalid>\nFixture",
    );
    expect(f.remoteGit(["show", `${head}:file.txt`])).toBe("candidate");
    expect(f.remoteGit(["show", `${head}:other.txt`])).toBe("moved");
  },
);

let endlesslyMoved = "";
runs(
  "a branch that moves every time ends the turn after three rebases",
  {
    moved: { file: "other.txt", content: "moved\n" },
    settle: () => ({ state: "moved", head: endlesslyMoved }),
  },
  async (f) => {
    endlesslyMoved = f.movedSha!;
    await f.untilPosted();
    expect(f.handedOver.map(({ sequence }) => sequence)).toEqual([0, 1, 2, 3]);
    expect(f.remoteBranch()).toBe(f.movedSha!);
    expect(f.posted[0]!.stopReason).toBe("error");
    expect(f.posted[0]!.errorMessage).toContain("the branch moved 4 times");
  },
);

runs(
  "a rebase onto the moved branch that conflicts names the files and leaves the branch alone",
  { moved: { file: "file.txt", content: "moved\n" } },
  async (f) => {
    await f.untilPosted();
    expect(f.handedOver).toHaveLength(1);
    expect(f.remoteBranch()).toBe(f.movedSha!);
    expect(f.posted[0]!.stopReason).toBe("error");
    expect(f.posted[0]!.errorMessage).toContain("conflicted in file.txt");
  },
);

runs(
  "a branch that is gone ends the turn without a rebase",
  { settle: () => ({ state: "moved", head: null }) },
  async (f) => {
    await f.untilPosted();
    expect(f.handedOver).toHaveLength(1);
    expect(f.posted[0]!.errorMessage).toContain("the branch of the candidate no longer exists");
  },
);
