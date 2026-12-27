import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git, runAgent, validateCandidateAttribution } from "../../src/acp";
import {
  commitPolicyMessage,
  policyCoauthors,
  policyPullRequestCredit,
  type GitCommitPolicy,
} from "../../src/core";
import {
  beginGitHubAttribution,
  beginImplementRun,
  consumeGitHubAttributionRequest,
  getItemRunCommitPolicy,
  getWorkItem,
  listJobs,
  openPawsStore,
  revokeGitHubAttribution,
  saveGitHubAttribution,
  saveRunCommitPolicy,
} from "../../src/db";
import { signRunnerCommand, verifyRunnerCommand } from "../../src/runner-protocol";
import { delegatorCommitCredit, issueWorkspaceSession } from "../../src/workspace";
import { copyMigratedPglite } from "../pglite";
import { startTestWork, TEST_STARTER, TEST_WORKSPACE, testIssue } from "../start-work";

export async function probeStandaloneAttribution(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const observations: string[] = [];
  const now = Date.now();
  const pgliteDir = join(root, "pglite");
  await copyMigratedPglite(pgliteDir);
  let opened = await openPawsStore({ url: null, pgliteDir });
  const db = opened.store;
  const item = await startTestWork(db, testIssue("ENG-1"), [
    { owner: "acme", repo: "app", remoteUrl: "https://github.com/acme/app" },
  ]);
  const session = await issueWorkspaceSession(db, {
    workspaceId: TEST_WORKSPACE,
    userId: TEST_STARTER,
    now,
  });
  const binding = {
    workspaceId: TEST_WORKSPACE,
    userId: TEST_STARTER,
    sessionHash: session.session.tokenHash,
  };
  const consent = async () => {
    const stateHash = randomUUID();
    await beginGitHubAttribution(db, binding, { stateHash, browserHash: stateHash, now });
    const { revision } = await consumeGitHubAttributionRequest(db, binding, {
      stateHash,
      browserHash: stateHash,
      now,
    });
    await saveGitHubAttribution(
      db,
      binding,
      {
        id: 8,
        login: "steerer",
        name: "Task Steerer",
        email: "8+steerer@users.noreply.github.com",
      },
      revision,
      now,
    );
  };
  const { run } = await beginImplementRun(db, item.id, now);
  const bot = {
    login: "paws-test[bot]",
    name: "Paws",
    email: "88+paws-test[bot]@users.noreply.github.com",
  };
  const policyForItem = async (): Promise<GitCommitPolicy> => ({
    bot,
    credit: await delegatorCommitCredit(db, item.id),
  });
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      requests.push(String(input instanceof Request ? input.url : input));
      throw new Error("The commit policy must not make network requests.");
    },
    { preconnect: realFetch.preconnect },
  ) as typeof fetch;
  try {
    const policy = await policyForItem();
    assert.deepEqual(policy, { bot, credit: null });
    assert.equal(policyCoauthors(policy).length, 0);
    assert.equal((await getWorkItem(db, item.id))!.state, "running");
    assert.equal((await listJobs(db)).filter((job) => job.queue === "run.resume").length, 0);
    observations.push("an unlinked starter gets a bot-only policy and the work keeps running");
    await consent();
    assert.deepEqual(policyCoauthors(await policyForItem()), [
      {
        id: 8,
        login: "steerer",
        name: "Task Steerer",
        email: "8+steerer@users.noreply.github.com",
      },
    ]);
    assert.equal(
      commitPolicyMessage("work", await policyForItem()),
      "work\n\nCo-authored-by: Task Steerer <8+steerer@users.noreply.github.com>\n",
    );
    await revokeGitHubAttribution(db, binding, now);
    assert.equal((await policyForItem()).credit, null);
    assert.equal((await getWorkItem(db, item.id))!.state, "running");
    assert.deepEqual(requests, []);
    observations.push(
      "linking credits exactly the starter from a local lookup, and revoking credit creates no hold",
    );
    await saveRunCommitPolicy(db, run.id, policy);
    await opened.close();
    opened = await openPawsStore({ url: null, pgliteDir });
    assert.deepEqual(await getItemRunCommitPolicy(opened.store, item.id), policy);
    const keys = generateKeyPairSync("ed25519");
    const envelope = signRunnerCommand({
      keyId: "proof",
      privateKey: keys.privateKey,
      command: {
        id: "command",
        runnerId: "runner",
        workspaceId: "workspace",
        issuedAt: now,
        expiresAt: now + 60_000,
        type: "run",
        runId: run.id,
        itemId: item.id,
        generation: 1,
        repository: { id: "fixture/repository", baseSha: "a".repeat(40) },
        profile: { agent: "claude", model: null },
        prompt: "Implement",
        commitPolicy: policy,
      },
    });
    const verified = verifyRunnerCommand(envelope, {
      runnerId: "runner",
      workspaceId: "workspace",
      now: now + 1,
      trustedKeys: new Map([["proof", keys.publicKey]]),
      allowedRepositories: ["fixture/repository"],
      claimCommand: () => true,
    });
    assert(verified.ok);
    observations.push(
      "standalone attribution persists across a database reopen and passes signed runner command validation",
    );
    const home = join(root, "home"),
      tree = join(root, "tree");
    mkdirSync(home);
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Original Human",
      GIT_AUTHOR_EMAIL: "human@example.invalid",
      GIT_COMMITTER_NAME: "Original Human",
      GIT_COMMITTER_EMAIL: "human@example.invalid",
    };
    await git(["init", "-b", "main", tree], { env });
    writeFileSync(join(tree, "base"), "ancestor");
    await git(["-C", tree, "add", "."], { env });
    await git(["-C", tree, "commit", "-m", "base"], { env });
    const base = (await git(["-C", tree, "rev-parse", "HEAD"], { env })).trim();
    const script = join(root, "script.json");
    writeFileSync(
      script,
      JSON.stringify({
        model: "fixture-model",
        steps: [
          { type: "fs_write", path: "change", content: "standalone change" },
          { type: "terminal", command: "git", args: ["add", "."] },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-m", commitPolicyMessage("standalone work", policy)],
          },
          { type: "end" },
        ],
      }),
    );
    const result = await runAgent({
      role: "implementer",
      profile: { agent: "claude", model: "fixture-model" },
      itemId: item.id,
      runId: run.id,
      worktreePath: tree,
      pawsRoot: join(root, "paws"),
      home,
      env,
      command: process.execPath,
      args: [
        resolve(import.meta.dir, "../../src/acp/testing/fake-agent.ts"),
        join(root, "acp-trace.json"),
        script,
      ],
      prompt: "Implement standalone issue",
      commitPolicy: policy,
    });
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.errorMessage, undefined);
    const head = (await git(["-C", tree, "rev-parse", "HEAD"], { env })).trim();
    await validateCandidateAttribution(tree, base, head, policy, env);
    const message = await git(["-C", tree, "show", "-s", "--format=%B", head], { env });
    assert.equal(message.match(/Co-authored-by:/g)?.length ?? 0, 0);
    assert.equal(policyPullRequestCredit(policy), "");
    observations.push(
      "actual ACP commit validates App bot attribution without unconsented human commit or PR credit",
    );
    writeFileSync(
      join(root, "observations.json"),
      JSON.stringify({ observations, passed: observations.length }, null, 2) + "\n",
    );
    return observations;
  } finally {
    globalThis.fetch = realFetch;
    await opened.close();
  }
}

if (import.meta.main) {
  const root = process.argv[2];
  assert(root, "Supply a fresh evidence directory");
  console.log(JSON.stringify(await probeStandaloneAttribution(root)));
}
