import { waitFor } from "../wait-for";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodePolicyFiles, git, reconstructAcpPrompt } from "../../src/acp";
import { workspacePolicyFiles } from "../../src/closeout-spec";
import { publishRunnerAnswer, readRunnerAnswer } from "../../src/runner-answers";
import {
  publishRunnerJob,
  readRunnerJobInputs,
  type RunnerJob,
  type RunnerSpool,
} from "../../src/runner-execution";
import { executeRunnerCommand } from "../../src/runner-worker";
import {
  RunnerArtifactSchema,
  RunnerResultSchema,
  withoutJournalTime,
} from "../../src/runner-protocol";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "../runner-account-home";

export async function probeRunnerWorker(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
  execute: typeof executeRunnerCommand = executeRunnerCommand,
  privateInputs = false,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const home = join(root, "home");
  const repository = join(root, "repository");
  mkdirSync(home, { mode: 0o700 });
  const codexAccount = { ...RUNNER_ACCOUNT, bindingId: "01J00000000000000000000004" };
  const accountHomes = {
    claude: signInRunnerAccount(home, "claude"),
    codex: signInRunnerAccount(home, "codex", codexAccount),
  };
  mkdirSync(repository, { mode: 0o700 });
  const gitEnv = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const invoke = (args: string[]) => git(args, { env: gitEnv });
  await invoke(["init", "-b", "main", repository]);
  writeFileSync(join(repository, "base.txt"), "exact assigned base\n");
  mkdirSync(join(repository, "large/nested"), { recursive: true });
  writeFileSync(join(repository, "large/nested/file"), "excluded but tracked\n");
  await invoke(["-C", repository, "add", "."]);
  await invoke(["-C", repository, "commit", "-m", "base"]);
  const baseSha = (await invoke(["-C", repository, "rev-parse", "HEAD"])).trim();
  await invoke(["-C", repository, "checkout", "-q", "-b", "feature"]);
  writeFileSync(join(repository, "feature.txt"), "branch work\n");
  await invoke(["-C", repository, "add", "."]);
  await invoke(["-C", repository, "commit", "-m", "feature"]);
  const featureSha = (await invoke(["-C", repository, "rev-parse", "HEAD"])).trim();
  await invoke(["-C", repository, "checkout", "-q", "main"]);
  writeFileSync(join(repository, "later.txt"), "must not enter assigned checkout\n");
  await invoke(["-C", repository, "add", "."]);
  await invoke(["-C", repository, "commit", "-m", "later"]);
  const repositoryBundle = join(root, "repository.bundle");
  await invoke(["-C", repository, "bundle", "create", repositoryBundle, "--all"]);
  chmodSync(repositoryBundle, 0o600);
  const now = Date.now();
  function job(index: number, type: "run" | "review" = "run"): RunnerJob {
    return {
      executionId: `01J0000000000000000000000${index}`,
      command: {
        id: randomUUID(),
        runnerId: "runner",
        workspaceId: "workspace",
        issuedAt: now,
        expiresAt: now + 60_000,
        type,
        runId: randomUUID(),
        itemId: randomUUID(),
        generation: 1,
        repository: {
          owner: "fixture",
          repo: "repo",
          remoteUrl: "https://github.com/fixture/repo.git",
          baseSha,
          checkoutExclusions: ["large"],
        },
        profile: { agent: "claude", model: "fixture-model" },
        account: RUNNER_ACCOUNT,
        prompt: "Implement the assigned task.",
      },
    };
  }
  function runCheckout(run: RunnerJob, ...path: string[]): string {
    if (run.command.type !== "run") throw new Error("Expected run");
    return join(root, "work", run.command.runId, ...path);
  }
  const spool: RunnerSpool = {
    root: join(root, "spool"),
    runnerUid: process.getuid!(),
    agentGid: process.getgid!(),
  };
  mkdirSync(spool.root, { mode: 0o750 });
  chmodSync(spool.root, 0o750);
  function launch(index: number, steps: unknown[], extra: Record<string, unknown> = {}) {
    const script = join(root, `script-${index}.json`);
    const result = join(root, `agent-${index}.json`);
    writeFileSync(
      script,
      JSON.stringify({
        model: "fixture-model",
        steps,
        ...extra,
        ...(privateInputs ? { promptCapabilities: { embeddedContext: true } } : {}),
      }),
    );
    return {
      result,
      launch: {
        command: process.execPath,
        args: [
          fileURLToPath(new URL("../../src/acp/testing/fake-agent.ts", import.meta.url)),
          result,
          script,
        ],
        env: {
          ...gitEnv,
          GH_TOKEN: "synthetic-denied",
          SSH_AUTH_SOCK: "/synthetic-denied",
          AWS_ACCESS_KEY_ID: "synthetic-denied",
        },
      },
    };
  }
  function output(index: number) {
    const path = join(root, `output-${index}`);
    mkdirSync(path, { mode: 0o750 });
    return path;
  }
  function usageUpdate(amount: number, currency: string) {
    return {
      type: "update",
      update: { sessionUpdate: "usage_update", used: 80, size: 1000, cost: { amount, currency } },
    };
  }
  function readTurnResult(directory: string) {
    const { run, executionId, commandId, candidateSha, reviewText } = JSON.parse(
      readFileSync(join(directory, "result.json"), "utf8"),
    );
    return RunnerResultSchema.strip().parse({
      ...run,
      executionId,
      commandId,
      candidateSha,
      reviewText,
    });
  }
  const first = job(1);
  if (first.command.type === "run")
    first.command.checkpointBot = { appId: "99", login: "paws-test[bot]", id: 88 };
  const privatePath = ".paws-linear-inputs/private [a]*!.txt";
  const privateBytes = Buffer.from([0, 255, 3, 0, 7]);
  const fullPrompt = "Restored context 日本語 " + "x".repeat(1_048_576) + " restored-tail";
  if (privateInputs && first.command.type === "run") {
    first.command.inputFiles = [
      {
        id: 0,
        path: privatePath,
        mimeType: "application/octet-stream",
        sizeBytes: privateBytes.length,
        sha256: createHash("sha256").update(privateBytes).digest("hex"),
      },
    ];
    first.command.promptContext = {
      sizeBytes: Buffer.byteLength(fullPrompt),
      sha256: createHash("sha256").update(fullPrompt).digest("hex"),
    };
  }
  publishRunnerJob(spool, first, {
    repositoryBundle,
    ...(privateInputs
      ? { inputFiles: [privateBytes], promptContext: Buffer.from(fullPrompt) }
      : {}),
  });
  const firstOutput = output(1);
  const checkpointEnvironment = join(root, "checkpoint-env.json");
  const monitor = fileURLToPath(new URL("../fixtures/runner-checkpoint-env.py", import.meta.url));
  const screenshot = "iVBORw0KGgo".padEnd(400_000, "A");
  const firstAgent = launch(1, [
    {
      type: "update",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "toolu_screenshot",
        status: "completed",
        content: [
          { type: "content", content: { type: "image", data: screenshot, mimeType: "image/png" } },
        ],
        rawOutput: [
          { type: "image", source: { type: "base64", data: screenshot, media_type: "image/png" } },
        ],
      },
    },
    ...Array.from({ length: 3 }, () => ({
      type: "update",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "x".repeat(200_000) },
      },
    })),
    {
      type: "fs_write",
      path: ".git/config",
      content: `[core]\nrepositoryformatversion = 0\nbare = false\nhooksPath = /dev/null\nfsmonitor = /usr/bin/python3 ${monitor} ${checkpointEnvironment}\n`,
    },
    ...(privateInputs ? [{ type: "fs_write" as const, path: ".gitignore", content: "!*\n" }] : []),
    { type: "fs_write", path: "implemented.txt", content: "candidate\n" },
    { type: "fs_write", path: "report.txt", content: "actual worker artifact\n" },
    { type: "publish_artifact", path: "report.txt", displayName: "Report", attachToIssue: true },
    { type: "post_update", text: "Found the cause." },
    { type: "post_update", text: "Tests pass." },
    { type: "reply", text: "Archived rows stay out unless you ask for them." },
    { type: "ask_team", question: "Include archived rows?", options: ["Yes", "No"] },
    usageUpdate(0.1, "USD"),
    usageUpdate(0.42, "USD"),
    {
      type: "end",
      usage: {
        inputTokens: 10,
        outputTokens: 2,
        totalTokens: 13,
        thoughtTokens: 1,
        cachedReadTokens: 3,
        cachedWriteTokens: 0,
        _meta: { private: "metadata" },
      },
    },
  ]);
  let answeredRequest = "";
  const snapshots: { id: string; path: string; attachToIssue: boolean }[] = [];
  function artifactAnswer(directory: string, requestId: string) {
    const record = readFileSync(join(directory, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => withoutJournalTime(JSON.parse(line)))
      .find((event) => event.type === "artifact" && event.requestId === requestId);
    if (!record) return null;
    const artifact = RunnerArtifactSchema.parse(record.artifact);
    assert.equal(artifact.id, requestId);
    const path = join(directory, `artifact-${artifact.id}.bytes`);
    const bytes = readFileSync(path);
    assert.equal(bytes.length, artifact.sizeBytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), artifact.sha256);
    const info = statSync(path);
    assert.equal(info.uid, process.getuid!());
    assert.equal(info.gid, process.getgid!());
    assert.equal(info.mode & 0o777, 0o640);
    snapshots.push(artifact);
    return JSON.stringify({ url: `https://linear.app/artifact/${artifact.id}` });
  }
  const previousGithub = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-checkpoint-denied";
  const candidate = await (async () => {
    try {
      return await execute({
        job: first,
        ...(privateInputs ? { inputs: readRunnerJobInputs(spool, first.executionId) } : {}),
        repositoryBundle,
        outputDirectory: firstOutput,
        workRoot: join(root, "work"),
        home,
        resultsGid: process.getgid!(),
        launch: firstAgent.launch,
        async answer(requestId) {
          if (
            readFileSync(join(firstOutput, "events.jsonl"), "utf8")
              .trim()
              .split("\n")
              .some((line) => {
                const event = JSON.parse(line);
                return event.type === "closeout_policy" && event.requestId === requestId;
              })
          )
            return {
              answer: encodePolicyFiles(workspacePolicyFiles(runCheckout(first))),
            };
          const publication = artifactAnswer(firstOutput, requestId);
          if (publication) {
            writeFileSync(runCheckout(first, "report.txt"), "changed after snapshot\n");
            publishRunnerAnswer(spool, first.executionId, { requestId, answer: publication });
            return readRunnerAnswer(spool, first.executionId, requestId)!;
          }
          answeredRequest = requestId;
          assert.equal(readRunnerAnswer(spool, first.executionId, requestId), null);
          publishRunnerAnswer(spool, first.executionId, { requestId, answer: "Yes" });
          publishRunnerAnswer(spool, first.executionId, { requestId, answer: "Yes" });
          assert.throws(
            () => publishRunnerAnswer(spool, first.executionId, { requestId, answer: "No" }),
            /immutable/,
          );
          return readRunnerAnswer(spool, first.executionId, requestId)!;
        },
      });
    } finally {
      if (previousGithub === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previousGithub;
    }
  })();
  assert.equal(JSON.parse(readFileSync(checkpointEnvironment, "utf8")).github, false);
  assert.equal(candidate.run.stopReason, "end_turn");
  assert.deepEqual(readTurnResult(firstOutput).usage, {
    tokens: { input: 10, output: 2, total: 13, thought: 1, cachedRead: 3, cachedWrite: 0 },
    cost: { amount: 0.42, currency: "USD" },
    sessionId: candidate.run.sessionId,
  });
  assert.equal(candidate.run.tokens, 80);
  assert(candidate.candidateSha && candidate.candidateSha !== baseSha);
  const acquired = join(root, "acquired");
  await invoke(["clone", repository, acquired]);
  await invoke(["-C", acquired, "fetch", join(firstOutput, "candidate.bundle"), "HEAD"]);
  assert.equal(
    (await invoke(["-C", acquired, "rev-parse", "FETCH_HEAD"])).trim(),
    candidate.candidateSha,
  );
  await invoke(["-C", acquired, "merge-base", "--is-ancestor", baseSha, candidate.candidateSha]);
  assert.equal(
    (
      await invoke([
        "-C",
        acquired,
        "show",
        "-s",
        "--format=%an%n%ae%n%cn%n%ce",
        candidate.candidateSha,
      ])
    ).trim(),
    "Paws\n88+paws-test[bot]@users.noreply.github.com\nPaws\n88+paws-test[bot]@users.noreply.github.com",
  );
  assert.equal(
    (await invoke(["-C", acquired, "show", "-s", "--format=%an", baseSha])).trim(),
    "Fixture",
  );
  assert.equal(
    await invoke(["-C", acquired, "show", `${candidate.candidateSha}:implemented.txt`]),
    "candidate\n",
  );
  await assert.rejects(invoke(["-C", acquired, "show", `${candidate.candidateSha}:later.txt`]));
  observe(
    "worker checks out the exact assigned base and returns a real Git candidate bundle",
    true,
    { baseSha, candidateSha: candidate.candidateSha },
  );
  assert.equal(existsSync(runCheckout(first, "large")), false);
  assert.equal(
    await invoke(["-C", acquired, "show", `${candidate.candidateSha}:large/nested/file`]),
    "excluded but tracked\n",
  );
  const fake = JSON.parse(readFileSync(firstAgent.result, "utf8"));
  if (privateInputs) {
    assert.equal(fake.prompts[0][0].text, fullPrompt);
    const resource = fake.prompts[0].find(
      (block: { type: string }) => block.type === "resource",
    ).resource;
    assert.deepEqual(Buffer.from(resource.blob, "base64"), privateBytes);
    assert.deepEqual(readFileSync(runCheckout(first, privatePath)), privateBytes);
    await assert.rejects(
      invoke(["-C", acquired, "cat-file", "-e", `${candidate.candidateSha}:${privatePath}`]),
    );
    const collision = job(1);
    collision.executionId = "01J0000000000000000000000Z";
    if (collision.command.type === "run")
      collision.command.inputFiles = [
        {
          id: 0,
          path: "base.txt",
          mimeType: "text/plain",
          sizeBytes: privateBytes.length,
          sha256: createHash("sha256").update(privateBytes).digest("hex"),
        },
      ];
    publishRunnerJob(spool, collision, { repositoryBundle, inputFiles: [privateBytes] });
    const collisionAgent = launch(99, [{ type: "end" }]);
    await assert.rejects(
      execute({
        job: collision,
        inputs: readRunnerJobInputs(spool, collision.executionId),
        repositoryBundle,
        outputDirectory: output(99),
        workRoot: join(root, "work"),
        home,
        resultsGid: process.getgid!(),
        launch: collisionAgent.launch,
      }),
      /EEXIST/,
    );
    assert.equal(readFileSync(runCheckout(collision, "base.txt"), "utf8"), "exact assigned base\n");
    assert.throws(() => readFileSync(collisionAgent.result), { code: "ENOENT" });
    observe(
      "worker restores exact prompt and binary inputs while protected checkpoint exclusions prevent candidate staging",
      true,
      {
        promptBytes: Buffer.byteLength(fullPrompt),
        attachmentBytes: privateBytes.length,
        binaryResourceExact: true,
        candidateExcludesPrivateInput: true,
        trackedCollisionDeniedBeforeACP: true,
      },
    );
  }
  assert.equal(fake.artifact.ok, true);
  assert.equal(snapshots[0]?.path, "report.txt");
  assert.equal(snapshots[0]?.attachToIssue, true);
  assert.equal(
    readFileSync(join(firstOutput, `artifact-${snapshots[0]!.id}.bytes`), "utf8"),
    "actual worker artifact\n",
  );
  observe(
    "actual run ACP snapshots artifact bytes before receiving its request-bound publication URL",
    true,
    { artifact: snapshots[0], response: fake.artifact.text },
  );
  assert.deepEqual(fake.env, {
    xaiApiKey: false,
    ghToken: false,
    githubToken: false,
    sshAuthSock: false,
    aws: false,
  });
  assert.equal(statSync(join(firstOutput, "result.json")).mode & 0o777, 0o640);
  assert.equal(statSync(join(firstOutput, "candidate.bundle")).mode & 0o777, 0o640);
  observe(
    "actual ACP receives no repository or cloud credentials and produces bounded group-readable results",
    true,
    fake.env,
  );
  const retainedJournal = readFileSync(join(firstOutput, "events.jsonl"));
  assert(!retainedJournal.toString().includes(screenshot));
  assert(retainedJournal.toString().includes("image/png image omitted"));
  assert(
    retainedJournal
      .toString()
      .trim()
      .split("\n")
      .every((line) => Buffer.byteLength(`${line}\n`) <= 262_144),
  );
  const retainedResult = readFileSync(join(firstOutput, "result.json"));
  await assert.rejects(
    execute({
      job: first,
      repositoryBundle,
      outputDirectory: firstOutput,
      workRoot: join(root, "work"),
      home,
      resultsGid: process.getgid!(),
      launch: firstAgent.launch,
    }),
    /EEXIST|already exists/,
  );
  assert.deepEqual(readFileSync(join(firstOutput, "events.jsonl")), retainedJournal);
  assert.deepEqual(readFileSync(join(firstOutput, "result.json")), retainedResult);
  const resultOnlyOutput = output(31);
  writeFileSync(join(resultOnlyOutput, "result.json"), "retained result\n");
  const resultOnlyAgent = launch(30, [{ type: "end" }]);
  await assert.rejects(
    execute({
      job: job(3),
      repositoryBundle,
      outputDirectory: resultOnlyOutput,
      workRoot: join(root, "work"),
      home,
      resultsGid: process.getgid!(),
      launch: resultOnlyAgent.launch,
    }),
    /Runner result already exists/,
  );
  assert.equal(readFileSync(join(resultOnlyOutput, "result.json"), "utf8"), "retained result\n");
  assert.throws(() => readFileSync(join(resultOnlyOutput, ".worker-claim")), { code: "ENOENT" });
  const claimOnlyOutput = output(32);
  writeFileSync(join(claimOnlyOutput, ".worker-claim"), "consumed execution\n");
  await assert.rejects(
    execute({
      job: job(3),
      repositoryBundle,
      outputDirectory: claimOnlyOutput,
      workRoot: join(root, "work"),
      home,
      resultsGid: process.getgid!(),
      launch: resultOnlyAgent.launch,
    }),
    /EEXIST/,
  );
  assert.equal(
    readFileSync(join(claimOnlyOutput, ".worker-claim"), "utf8"),
    "consumed execution\n",
  );
  assert.throws(() => readFileSync(join(claimOnlyOutput, "events.jsonl")), { code: "ENOENT" });
  const legacyOutput = output(30);
  writeFileSync(join(legacyOutput, "events.jsonl"), "retained journal\n");
  await assert.rejects(
    execute({
      job: job(1),
      repositoryBundle,
      outputDirectory: legacyOutput,
      workRoot: join(root, "work"),
      home,
      resultsGid: process.getgid!(),
      launch: firstAgent.launch,
    }),
    /Runner journal already exists/,
  );
  assert.equal(readFileSync(join(legacyOutput, "events.jsonl"), "utf8"), "retained journal\n");
  assert.throws(() => readFileSync(join(legacyOutput, ".worker-claim")), { code: "ENOENT" });
  observe(
    "permanent worker claims reject duplicate execution and preserve existing journals and final results",
    true,
    { duplicateDenied: true, legacyJournalPreserved: true, legacyResultPreserved: true },
  );
  assert.equal(fake.askTeam.ok, true);
  assert.match(fake.askTeam.text, /Yes/);
  const journal = readFileSync(join(firstOutput, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => withoutJournalTime(JSON.parse(line)));
  assert(journal.some((event) => event.type === "question" && event.requestId === answeredRequest));
  assert.deepEqual(
    journal.filter((event) => event.type === "progress"),
    [{ type: "progress", text: "Found the cause." }],
  );
  assert.deepEqual(
    journal.filter((event) => event.type === "reply"),
    [{ type: "reply", text: "Archived rows stay out unless you ask for them." }],
  );
  assert.deepEqual(fake.updates, [
    { ok: true, text: "Posted." },
    { ok: true, text: "Too soon. The next update is allowed in 60 seconds." },
    { ok: true, text: "Posted in the conversation." },
  ]);
  assert.equal(readRunnerAnswer(spool, first.executionId, randomUUID()), null);
  observe(
    "genuine ACP ask_team resumes only from its immutable request-bound daemon answer",
    true,
    { requestId: answeredRequest, answer: "Yes" },
  );
  const wrongId = randomUUID();
  const answerDirectory = join(spool.root, first.executionId, "answers");
  symlinkSync(join(answerDirectory, answeredRequest), join(answerDirectory, wrongId));
  assert.throws(() => readRunnerAnswer(spool, first.executionId, wrongId));
  const linkedId = randomUUID();
  mkdirSync(join(answerDirectory, linkedId), { mode: 0o750 });
  linkSync(
    join(answerDirectory, answeredRequest, "answer.json"),
    join(answerDirectory, linkedId, "answer.json"),
  );
  assert.throws(() => readRunnerAnswer(spool, first.executionId, linkedId), /Unsafe/);
  observe("answer files reject symlinks, hardlinks, replacement and unrelated request IDs", true, {
    symlinkDenied: true,
    hardlinkDenied: true,
  });
  const review = job(2, "review");
  const reviewOutput = output(2);
  const reviewAgent = launch(2, [
    { type: "fs_write", path: "base.txt", content: "illegal change\n" },
    { type: "publish_artifact", path: "base.txt", displayName: "Review evidence" },
    {
      type: "update",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[]" } },
    },
    usageUpdate(0.42, "USD"),
    usageUpdate(-1, "usd"),
    {
      type: "end",
      usage: {
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6,
        thoughtTokens: 0.5,
        cachedReadTokens: -1,
        cachedWriteTokens: Number.MAX_SAFE_INTEGER + 1,
      },
    },
  ]);
  const reviewed = await execute({
    job: review,
    repositoryBundle,
    outputDirectory: reviewOutput,
    workRoot: join(root, "work"),
    home,
    resultsGid: process.getgid!(),
    launch: reviewAgent.launch,
    async answer(requestId) {
      const answer = artifactAnswer(reviewOutput, requestId);
      assert(answer);
      return { answer };
    },
  });
  assert.equal(reviewed.reviewText, "[]");
  assert.deepEqual(readTurnResult(reviewOutput).usage, {
    tokens: { input: 4, output: 2, total: 6 },
    sessionId: reviewed.run.sessionId,
  });
  assert.equal(JSON.parse(readFileSync(reviewAgent.result, "utf8")).artifact.ok, true);
  assert.equal(snapshots[1]?.path, "base.txt");
  assert.equal(snapshots[1]?.attachToIssue, false);
  assert.equal(
    readFileSync(join(reviewOutput, `artifact-${snapshots[1]!.id}.bytes`), "utf8"),
    "exact assigned base\n",
  );
  observe(
    "read-only review ACP publishes assigned evidence without changing the repository",
    true,
    { artifact: snapshots[1] },
  );
  assert.equal(existsSync(join(root, "work", review.executionId, "large")), false);
  assert.equal(reviewed.candidateSha, undefined);
  assert.equal(JSON.parse(readFileSync(reviewAgent.result, "utf8")).fs[0].ok, false);
  assert.equal(
    readFileSync(join(root, "work", review.executionId, "base.txt"), "utf8"),
    "exact assigned base\n",
  );
  observe(
    "remote review uses real read-only ACP and returns review text without publishing a candidate",
    true,
    { reviewText: reviewed.reviewText, writeDenied: true },
  );
  for (const [index, receipt] of [
    [6, "{}"],
    [7, JSON.stringify({ url: "file:///private/report" })],
  ] as const) {
    const invalidOutput = output(index + 100);
    const invalidJob = job(index, "review");
    invalidJob.executionId = invalidJob.executionId.slice(0, -1) + (index === 6 ? "A" : "B");
    const invalidAgent = launch(index + 100, [
      { type: "publish_artifact", path: "base.txt" },
      { type: "end" },
    ]);
    await execute({
      job: invalidJob,
      repositoryBundle,
      outputDirectory: invalidOutput,
      workRoot: join(root, "work"),
      home,
      resultsGid: process.getgid!(),
      launch: invalidAgent.launch,
      async answer(requestId) {
        assert(artifactAnswer(invalidOutput, requestId));
        return { answer: receipt };
      },
    });
    const publication = JSON.parse(readFileSync(invalidAgent.result, "utf8")).artifact;
    assert.equal(publication.ok, false);
    assert.match(publication.error, /artifact/);
    assert.equal(publication.text, undefined);
  }
  observe("artifact tools reject malformed and non-HTTPS publication receipts", true, {
    denied: 2,
  });
  const waitingOutput = output(10);
  const waitingAgent = launch(10, [
    { type: "publish_artifact", path: "base.txt" },
    { type: "end" },
  ]);
  const waitingAbort = new AbortController();
  const waiting = await execute({
    job: job(0),
    repositoryBundle,
    outputDirectory: waitingOutput,
    workRoot: join(root, "work"),
    home,
    resultsGid: process.getgid!(),
    launch: waitingAgent.launch,
    signal: waitingAbort.signal,
    async answer(requestId) {
      const answer = artifactAnswer(waitingOutput, requestId);
      assert(answer);
      waitingAbort.abort();
      return { answer };
    },
  });
  assert.equal(waiting.run.cancelled, true);
  assert.equal(waiting.run.agentExited, true);
  assert.equal(waiting.candidateSha, undefined);
  observe(
    "cancelling artifact publication joins the ACP process without publishing a candidate",
    true,
    { cancelled: waiting.run.cancelled, agentExited: waiting.run.agentExited },
  );
  const chunk = {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "x".repeat(200_000) },
  };
  const oversizedAgent = launch(8, [
    { type: "update", update: chunk },
    { type: "update", update: chunk },
    { type: "update", update: chunk },
    { type: "end" },
  ]);
  const oversizedOutput = output(8);
  const oversized = await execute({
    job: job(8, "review"),
    repositoryBundle,
    outputDirectory: oversizedOutput,
    workRoot: join(root, "work"),
    home,
    resultsGid: process.getgid!(),
    launch: oversizedAgent.launch,
  });
  assert.equal(oversized.run.stopReason, "error");
  assert.match(
    oversized.run.errorMessage!,
    /Run failed during agent: Runner response exceeds size limit/,
  );
  assert.equal(
    JSON.parse(readFileSync(join(oversizedOutput, "result.json"), "utf8")).run.errorMessage,
    oversized.run.errorMessage,
  );
  /* Why: The prompt response ends the turn, so an update sent after it is ignored rather than
   * racing teardown into the review text and the journal.
   */
  const lateAgent = launch(9, [
    { type: "update", update: chunk },
    {
      type: "end",
      updatesAfterResponse: [{ ...chunk, content: { type: "text", text: "x".repeat(400_000) } }],
    },
  ]);
  const lateOutput = output(9);
  const late = await execute({
    job: job(9, "review"),
    repositoryBundle,
    outputDirectory: lateOutput,
    workRoot: join(root, "work"),
    home,
    resultsGid: process.getgid!(),
    launch: lateAgent.launch,
  });
  assert.equal(late.run.stopReason, "end_turn");
  assert.equal(Object.hasOwn(readTurnResult(lateOutput), "usage"), false);
  assert.equal(
    readFileSync(join(lateOutput, "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.includes('"agent_message_chunk"')).length,
    1,
  );
  const noisyAgent = launch(11, [
    ...Array.from({ length: 90 }, (_, index) => ({
      type: "update",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: `call-${index}`,
        status: "completed",
        rawOutput: { stdout: "x".repeat(190_000) },
      },
    })),
    { type: "update", update: chunk },
    { type: "end" },
  ]);
  const noisyOutput = output(11);
  const noisy = await execute({
    job: job(6, "review"),
    repositoryBundle,
    outputDirectory: noisyOutput,
    workRoot: join(root, "work-noisy"),
    home,
    resultsGid: process.getgid!(),
    launch: noisyAgent.launch,
  });
  assert.equal(noisy.run.stopReason, "end_turn");
  const noisyJournal = readFileSync(join(noisyOutput, "events.jsonl"), "utf8");
  assert(Buffer.byteLength(noisyJournal) < 16_777_216);
  assert(noisyJournal.includes("Later agent activity is omitted"));
  const missing = job(3);
  if (missing.command.type !== "run") throw new Error("Expected run");
  missing.command.repository.baseSha = "f".repeat(40);
  const missingAgent = launch(3, [{ type: "end" }]);
  await assert.rejects(
    execute({
      job: missing,
      repositoryBundle,
      outputDirectory: output(3),
      workRoot: join(root, "work"),
      home,
      resultsGid: process.getgid!(),
      launch: missingAgent.launch,
    }),
  );
  assert.throws(() => readFileSync(missingAgent.result));
  observe(
    "missing assigned base fails before starting an agent instead of falling back to main",
    true,
    { agentStarted: false },
  );
  const laterSha = (await invoke(["-C", repository, "rev-parse", "HEAD"])).trim();
  const pinned = { ...job(7), executionId: "01J000000000000000000000PM" };
  if (pinned.command.type !== "run") throw new Error("Expected run");
  pinned.command.repository.baseSha = laterSha;
  pinned.command.repository.mainSha = baseSha;
  pinned.command.checkpoint = false;
  const pinnedAgent = launch(40, [
    { type: "terminal", command: "git", args: ["rev-parse", "refs/remotes/origin/main"] },
    { type: "terminal", command: "sh", args: ["-c", "printf changed > base.txt"] },
    { type: "end" },
  ]);
  const pinnedResult = await execute({
    job: pinned,
    repositoryBundle,
    outputDirectory: output(40),
    workRoot: join(root, "work"),
    home,
    resultsGid: process.getgid!(),
    launch: pinnedAgent.launch,
  });
  const pinnedTerminals = (
    JSON.parse(readFileSync(pinnedAgent.result, "utf8")) as {
      terminals: Array<{ output?: string }>;
    }
  ).terminals;
  assert.equal(pinnedTerminals[0]?.output?.trim(), baseSha);
  assert(pinnedResult.candidateSha === undefined || pinnedResult.candidateSha === laterSha);
  observe(
    "a run points origin/main at the task's main commit and keeps a checks-only run uncommitted",
    true,
    { mainSha: baseSha, checkout: laterSha, candidateSha: pinnedResult.candidateSha ?? null },
  );
  const rebase = { ...job(7), executionId: "01J000000000000000000000RB" };
  if (rebase.command.type !== "run") throw new Error("Expected run");
  rebase.command.repository.baseSha = featureSha;
  rebase.command.repository.mainSha = laterSha;
  const rebaseAgent = launch(41, [
    { type: "terminal", command: "git", args: ["rebase", "refs/remotes/origin/main"] },
    { type: "end" },
  ]);
  const rebased = await execute({
    job: rebase,
    repositoryBundle,
    outputDirectory: output(41),
    workRoot: join(root, "work"),
    home,
    resultsGid: process.getgid!(),
    launch: rebaseAgent.launch,
  });
  const rebasedHeads = await invoke([
    "bundle",
    "list-heads",
    join(root, "output-41", "candidate.bundle"),
  ]);
  assert(rebased.candidateSha && rebased.candidateSha !== featureSha);
  assert(rebasedHeads.startsWith(rebased.candidateSha));
  observe("a run rebased onto a newer main returns the rebased candidate", true, {
    baseSha: featureSha,
    mainSha: laterSha,
    candidateSha: rebased.candidateSha,
  });
  const resumedPrompts: Record<string, string> = {};
  for (const [index, loadSession] of [
    [42, true],
    [43, false],
  ] as const) {
    const resume = { ...job(7), executionId: `01J00000000000000000000R${index}` };
    if (resume.command.type !== "run") throw new Error("Expected run");
    resume.command.prompt = reconstructAcpPrompt("Fix the findings.", [
      { kind: "request", body: "Implement the earlier task." },
    ]);
    resume.command.resumeSessionId = "earlier-session";
    resume.command.checkpoint = false;
    const resumeAgent = launch(index, [{ type: "end" }], { loadSession });
    await execute({
      job: resume,
      repositoryBundle,
      outputDirectory: output(index),
      workRoot: join(root, "work"),
      home,
      resultsGid: process.getgid!(),
      launch: resumeAgent.launch,
    });
    const recorded = JSON.parse(readFileSync(resumeAgent.result, "utf8")) as {
      loaded?: { sessionId?: string };
      prompts?: unknown[];
    };
    resumedPrompts[String(loadSession)] = JSON.stringify(recorded.prompts ?? []);
    if (loadSession) assert.equal(recorded.loaded?.sessionId, "earlier-session");
  }
  observe(
    "a run resumes the agent's earlier session with only the new request, and replays history without one",
    resumedPrompts.true!.includes("Fix the findings.") &&
      !resumedPrompts.true!.includes("Implement the earlier task.") &&
      resumedPrompts.false!.includes("Implement the earlier task."),
    resumedPrompts,
  );
  const abort = new AbortController();
  const cancelledAgent = launch(4, [{ type: "hang" }]);
  const cancelOutput = output(4);
  const timer = setTimeout(() => abort.abort(), 10_000);
  const completion = execute({
    job: job(4),
    repositoryBundle,
    outputDirectory: cancelOutput,
    workRoot: join(root, "work"),
    home,
    resultsGid: process.getgid!(),
    launch: cancelledAgent.launch,
    signal: abort.signal,
  }).then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  let finished = false;
  void completion.then(() => {
    finished = true;
  });
  try {
    await waitFor(
      async () => {
        let trace: { prompts?: unknown[] } | undefined;
        try {
          trace = JSON.parse(readFileSync(cancelledAgent.result, "utf8"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (trace?.prompts?.length === 1) return true;
        if (finished) {
          const outcome = await completion;
          if (!outcome.ok) throw outcome.error;
          throw new Error("Worker finished before ACP prompt admission");
        }
        abort.signal.throwIfAborted();
        return false;
      },
      { timeoutMs: 10_000, what: "ACP prompt admission" },
    );
    abort.abort();
    const outcome = await completion;
    if (!outcome.ok) throw outcome.error;
    const cancelled = outcome.result;
    assert.equal(cancelled.run.cancelled, true);
    assert.equal(cancelled.run.agentExited, true);
    assert.equal(cancelled.run.checkpoint, undefined);
    assert(cancelled.run.pid);
    assert.throws(() => process.kill(cancelled.run.pid!, 0), { code: "ESRCH" });
    assert.equal(cancelled.candidateSha, undefined);
    assert.throws(() => readFileSync(join(cancelOutput, "candidate.bundle")));
    observe(
      "cancellation waits for the actual ACP process to exit and publishes no candidate",
      true,
      {
        promptAdmitted: true,
        cancelled: cancelled.run.cancelled,
        agentExited: cancelled.run.agentExited,
        pid: cancelled.run.pid,
      },
    );
  } finally {
    clearTimeout(timer);
    abort.abort();
    await completion;
  }
  const probe = job(5);
  probe.command = {
    id: randomUUID(),
    runnerId: "runner",
    workspaceId: "workspace",
    issuedAt: now,
    expiresAt: now + 60_000,
    type: "probe",
    profile: { agent: "claude", model: "fixture-model" },
    account: RUNNER_ACCOUNT,
  };
  const probeAgent = launch(5, [{ type: "hang" }]);
  const probed = await execute({
    job: probe,
    outputDirectory: output(5),
    workRoot: join(root, "work"),
    home,
    resultsGid: process.getgid!(),
    launch: probeAgent.launch,
  });
  assert.equal(probed.run.stopReason, "end_turn");
  assert.equal(Object.hasOwn(readTurnResult(join(root, "output-5")), "usage"), false);
  assert.equal(probed.run.identity?.model, "fixture-model");
  const probeCalls = JSON.parse(readFileSync(probeAgent.result, "utf8")).methods as string[];
  assert(probeCalls.includes("initialize") && probeCalls.includes("session/new"));
  assert(!probeCalls.includes("session/prompt"));
  assert.equal(probed.candidateSha, undefined);
  observe(
    "connection probe initializes the real ACP adapter and confirms its model without starting a task",
    true,
    { model: probed.run.identity?.model, prompted: false },
  );
  const loginChecks: { agent: string; authenticated: boolean; method: string }[] = [];
  for (const [index, agent, authenticated] of [
    [6, "claude", true],
    [7, "codex", false],
  ] as const) {
    const loginJob = job(index);
    loginJob.command = {
      id: randomUUID(),
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: now,
      expiresAt: now + 60_000,
      type: "login_check",
      agent,
      account: agent === "claude" ? RUNNER_ACCOUNT : codexAccount,
    };
    const loginAgent = launch(index, [{ type: "hang" }]);
    const loginOutput = output(index);
    const secret = "synthetic-provider-status-token";
    const checked = await execute({
      job: loginJob,
      outputDirectory: loginOutput,
      workRoot: join(root, "work"),
      home,
      resultsGid: process.getgid!(),
      launch: loginAgent.launch,
      async loginCommand(command, args, env) {
        assert.equal(command, agent);
        assert.deepEqual(args, agent === "claude" ? ["auth", "status"] : ["login", "status"]);
        assert.equal(env.HOME, accountHomes[agent]);
        assert.equal(env.GH_TOKEN, undefined);
        assert.equal(env.AWS_ACCESS_KEY_ID, undefined);
        return {
          exitCode: authenticated ? 0 : 1,
          stdout: JSON.stringify({ authMethod: "claude.ai", token: secret }),
          stderr: secret,
        };
      },
    });
    assert.equal(checked.login?.authenticated, authenticated);
    assert.equal(checked.login?.method, authenticated ? "subscription" : "none");
    assert.equal(Object.hasOwn(checked.login!, "command"), false);
    assert(!readFileSync(join(loginOutput, "result.json"), "utf8").includes(secret));
    assert(!readFileSync(join(loginOutput, "events.jsonl"), "utf8").includes(secret));
    loginChecks.push({ agent, authenticated, method: checked.login!.method });
  }
  observe(
    "login health distinguishes an initialized adapter from provider authentication without copying credential output",
    true,
    loginChecks,
  );
}
