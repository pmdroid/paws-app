import { askedQuestions, attachTestWork, postedTexts, type TestIssue } from "./start-work";
import { existsSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import path from "node:path";

import { expect, test } from "bun:test";

import type { FakeResult, FakeScript } from "../src/acp/testing/script";

import { JOB_KIND, systemClock } from "../src/core";
import { type Db, JobLoop, OutboxDispatcher } from "../src/db";
import { createFakeGitHub, fakeMergeReadiness } from "../packages/plugin-github/src/github";

import {
  emptyReview,
  githubClient,
  isMergeReadiness,
  repoLayout,
  stateOfPg as stateOf,
  tickWithRestartsPg as tickWithRestarts,
  writeOk,
} from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import {
  fakeAgent,
  PRIVATE_KEY,
  publicationGitExec,
  afterPullRequest,
  runCiFix,
  runRebaseConflict,
  withGitIdentity,
  commitOnMain,
  wakeJobs,
  setState,
  reopenable,
  queuedSummaries,
  itemOf,
  settled,
  debug,
  sourceIdentifier,
} from "./loop-e2e-support";
import { forGitHub } from "./github-repository";

const openQuestion = async (db: Db) =>
  (await askedQuestions(db)).find((question) => question.status === "open");

test("by default a rebased head merges on green CI without running Closeout again", async () => {
  const result = await withGitIdentity(() => runRebaseConflict());
  expect(result.state, result.detail).toBe("merged");
  expect(result.merged, result.detail).toBe(1);
  expect(result.mergedOnMovedMain, result.detail).toBe(true);
  expect(result.rounds, result.detail).toEqual([]);
  expect(result.reviews, result.detail).toBe(result.reviewsBeforeUpdate);
  expect(afterPullRequest(result.summaries), result.detail).toEqual([
    "ENG-73: waiting to merge",
    "ENG-73: waiting for GitHub CI",
    "ENG-73: waiting to merge",
    "ENG-73: merged",
  ]);
}, 120_000);

test("with main_moved set to closeout a rebased head is verified again before it merges", async () => {
  const result = await withGitIdentity(() =>
    runRebaseConflict({ toml: '[merge]\nmain_moved = "closeout"\n' }),
  );
  expect(result.state, result.detail).toBe("merged");
  expect(result.merged, result.detail).toBe(1);
  expect(result.mergedOnMovedMain, result.detail).toBe(true);
  expect(result.rounds, result.detail).toHaveLength(1);
  expect(result.reviews, result.detail).toBeGreaterThan(result.reviewsBeforeUpdate);
  const rebased = `Rebased onto main ${result.movedMain.slice(0, 7)}, re-verifying.`;
  expect(result.summaries, result.detail).not.toContain(rebased);
  expect(result.thoughts, result.detail).not.toContain(rebased);
}, 120_000);

test("a task merges while a second task in the same repository also waits to merge", async () => {
  const layout = await repoLayout("paws-e2e-");
  const issues: TestIssue[] = [
    { id: "pair-a", identifier: "ENG-81", title: "Write a.txt" },
    { id: "pair-b", identifier: "ENG-82", title: "Write b.txt" },
  ];
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const client = githubClient(layout.bare, github);
  let sequence = 0;
  const orchestrator = attachTestWork({
    store: db,
    issues,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec,
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: {
        async request(req) {
          const response = await client.request(req);
          if (req.path !== "/graphql" || (await stateOf(db, "ENG-82")) === "merge_queue")
            return response;
          const body = fakeMergeReadiness(
            (req.body as { variables: { head: string } }).variables.head,
          );
          body.data.repository.object.statusCheckRollup.contexts.nodes = [
            { name: "ci", conclusion: null },
          ];
          return { status: 200, body };
        },
      },
    })),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `pair-${sequence}.json`);
      const resultPath =
        input.purpose === "implement" ? path.join(layout.root, `pair-result-${sequence}.json`) : "";
      const file = sourceIdentifier(input.itemId) === "ENG-81" ? "a.txt" : "b.txt";
      const steps: FakeScript["steps"] =
        input.purpose === "implement"
          ? [
              { type: "fs_write", path: path.join(input.worktree, file), content: "done\n" },
              { type: "end" },
            ]
          : emptyReview().steps;
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return {
        command: process.execPath,
        args: [fakeAgent, resultPath, scriptPath],
        env: process.env,
      };
    },
  });
  try {
    await commitOnMain(layout.bare, "ok\n");
    await orchestrator.startIssue("pair-a");
    await orchestrator.startIssue("pair-b");
    const deadline = Date.now() + 80_000;
    while (Date.now() < deadline && (await stateOf(db, "ENG-81")) !== "merge_queue") {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    await setState(db, (await itemOf(db, "ENG-82"))!.id, "merge_queue");
    while (Date.now() < deadline && !(await settled(db, "ENG-81"))) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    expect(await stateOf(db, "ENG-81"), await debug(layout, db)).toBe("merged");
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}, 120_000);

test("PR publication posts one response, a restart adds nothing, and the merge keeps the agent's title and body", async () => {
  const layout = await repoLayout("paws-e2e-");
  const issues: TestIssue[] = [
    {
      id: "pr-tool",
      identifier: "ENG-90",
      title: "Write ok.txt",
      description: null,
    },
  ];
  const reopen = await reopenable(layout);
  let { store: db, close } = await reopen();
  let jobs = new JobLoop(db, systemClock);
  let outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const client = githubClient(layout.bare, github);
  const titles: string[] = [];
  let sequence = 0;
  let ciReady = false;
  const prompts: string[] = [];
  const attach = () =>
    attachTestWork({
      store: db,
      issues,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      ciReadDebounceMs: 0,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      publicationGitExec,
      githubForRepository: forGitHub(() => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: PRIVATE_KEY,
        client: {
          async request(req) {
            if (req.method === "PUT" && req.path.endsWith("/merge"))
              titles.push((req.body as { commit_title?: string }).commit_title ?? "");
            if (isMergeReadiness(req) && github.opened.length > 0 && !ciReady) {
              const body = fakeMergeReadiness(
                (req.body as { variables: { head: string } }).variables.head,
              );
              body.data.repository.object.statusCheckRollup.contexts.nodes = [
                { name: "ci", conclusion: null },
              ];
              return { status: 200, body };
            }
            return client.request(req);
          },
        },
      })),
      launch(input) {
        sequence += 1;
        if (input.purpose === "implement") prompts.push(input.prompt);
        const scriptPath = path.join(layout.root, `pr-tool-${sequence}.json`);
        const resultPath =
          input.purpose === "implement"
            ? path.join(layout.root, `pr-tool-result-${sequence}.json`)
            : "";
        const steps: FakeScript["steps"] =
          input.purpose === "implement"
            ? [
                writeOk(input.worktree, `revision-${prompts.length}\n`),
                {
                  type: "open_pull_request",
                  title: "Add ok.txt for the seeded check",
                  body: "Writes ok.txt.\n\nVerified with test -f ok.txt.",
                },
                { type: "end" },
              ]
            : emptyReview().steps;
        writeFileSync(
          scriptPath,
          JSON.stringify({
            model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
            steps,
          }),
        );
        return {
          command: process.execPath,
          args: [fakeAgent, resultPath, scriptPath],
          env: process.env,
        };
      },
    });
  let orchestrator = attach();
  try {
    await orchestrator.startIssue("pr-tool");
    const deadline = Date.now() + 150_000;
    const responses = () => postedTexts(db, "response");
    while (Date.now() < deadline && github.opened.length === 0) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    expect(await stateOf(db, "ENG-90"), await debug(layout, db)).toBe("merge_queue");
    expect(github.merged).toHaveLength(0);
    expect(await responses()).toHaveLength(1);
    const firstResponse = (await responses())[0]!;
    expect(firstResponse).toMatchObject({
      itemId: (await itemOf(db, "ENG-90"))!.id,
      body: expect.stringContaining("https://github.com/"),
    });
    await wakeJobs(db, JOB_KIND.merge);
    await tickWithRestarts(jobs, orchestrator, db);
    expect(await responses()).toHaveLength(1);
    expect((await postedTexts(db)).at(-1)).toEqual(firstResponse);
    await orchestrator.shutdown();
    await outbox.idle();
    await close();
    ({ store: db, close } = await reopen());
    jobs = new JobLoop(db, systemClock);
    outbox = new OutboxDispatcher(db, systemClock);
    orchestrator = attach();
    await wakeJobs(db, JOB_KIND.merge);
    await tickWithRestarts(jobs, orchestrator, db);
    expect(await responses()).toHaveLength(1);
    expect((await postedTexts(db)).at(-1)).toEqual(firstResponse);
    ciReady = true;
    while (Date.now() < deadline && (await stateOf(db, "ENG-90")) !== "merged") {
      await wakeJobs(db, JOB_KIND.merge);
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    expect(await stateOf(db, "ENG-90"), await debug(layout, db)).toBe("merged");
    expect(prompts).toHaveLength(1);
    expect(github.opened).toHaveLength(1);
    expect(await responses()).toHaveLength(2);
    expect((await postedTexts(db)).at(-1)).toMatchObject({
      kind: "response",
      body: expect.stringContaining("Merged #"),
    });
    expect(github.opened[0]?.title).toBe("Add ok.txt for the seeded check");
    expect(titles).toEqual(
      github.merged.map((pull) => `Add ok.txt for the seeded check (#${pull.number})`),
    );
    expect(github.opened[0]?.body).toStartWith(
      "Writes ok.txt.\n\nVerified with test -f ok.txt.\n\n**Closeout: accepted**",
    );
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}, 180_000);

test("post_update posts one thought and refuses a second update within a minute", async () => {
  const layout = await repoLayout("paws-e2e-");
  const issues: TestIssue[] = [
    {
      id: "update-tool",
      identifier: "ENG-93",
      title: "Write ok.txt",
      description: null,
    },
  ];
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const resultPath = path.join(layout.root, "update-tool-result.json");
  let sequence = 0;
  const orchestrator = attachTestWork({
    store: db,
    issues,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec,
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: githubClient(layout.bare, github),
    })),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `update-tool-${sequence}.json`);
      const steps: FakeScript["steps"] =
        input.purpose === "implement"
          ? [
              { type: "post_update", text: "Found the cause: ok.txt was never written." },
              { type: "post_update", text: "Tests pass." },
              writeOk(input.worktree),
              { type: "end" },
            ]
          : emptyReview().steps;
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return {
        command: process.execPath,
        args: [fakeAgent, input.purpose === "implement" ? resultPath : "", scriptPath],
        env: process.env,
      };
    },
  });
  try {
    await orchestrator.startIssue("update-tool");
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !existsSync(resultPath)) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    const result = JSON.parse(await readFile(resultPath, "utf8")) as FakeResult;
    expect(result.updates).toEqual([
      { ok: true, text: "Posted." },
      { ok: true, text: "Too soon. The next update is allowed in 60 seconds." },
    ]);
    while (Date.now() < deadline && !(await settled(db, "ENG-93"))) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    expect(await stateOf(db, "ENG-93"), await debug(layout, db)).toBe("merged");
    expect(
      (await postedTexts(db)).filter((update) => update.body.startsWith("Found the cause")),
    ).toMatchObject([{ kind: "thought", body: "Found the cause: ok.txt was never written." }]);
    expect((await postedTexts(db)).some((update) => update.body === "Tests pass.")).toBe(false);
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}, 120_000);

test("reply posts each answer as a response and refuses a sixth in one turn", async () => {
  const layout = await repoLayout("paws-e2e-");
  const issues: TestIssue[] = [
    {
      id: "reply-tool",
      identifier: "ENG-94",
      title: "Write ok.txt",
      description: null,
    },
  ];
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const resultPath = path.join(layout.root, "reply-tool-result.json");
  let sequence = 0;
  const orchestrator = attachTestWork({
    store: db,
    issues,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec,
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: githubClient(layout.bare, github),
    })),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `reply-tool-${sequence}.json`);
      const steps: FakeScript["steps"] =
        input.purpose === "implement"
          ? [
              ...[1, 2, 3, 4, 5, 6].map((n) => ({ type: "reply" as const, text: `Answer ${n}.` })),
              writeOk(input.worktree),
              { type: "end" },
            ]
          : emptyReview().steps;
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return {
        command: process.execPath,
        args: [fakeAgent, input.purpose === "implement" ? resultPath : "", scriptPath],
        env: process.env,
      };
    },
  });
  try {
    await orchestrator.startIssue("reply-tool");
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !existsSync(resultPath)) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    const result = JSON.parse(await readFile(resultPath, "utf8")) as FakeResult;
    expect(result.updates).toEqual([
      ...[1, 2, 3, 4, 5].map(() => ({ ok: true, text: "Posted in the conversation." })),
      { ok: true, text: "Not posted: at most 5 replies per turn" },
    ]);
    while (Date.now() < deadline && !(await settled(db, "ENG-94"))) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    expect(await stateOf(db, "ENG-94"), await debug(layout, db)).toBe("merged");
    expect(
      (await postedTexts(db)).filter((update) => update.body.startsWith("Answer ")),
    ).toMatchObject([1, 2, 3, 4, 5].map((n) => ({ kind: "response", body: `Answer ${n}.` })));
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}, 120_000);

test.each([false, true])(
  "CI repair continues after PR completion and can ask for help: %s",
  async (ask) => {
    const layout = await repoLayout("paws-e2e-");
    const issues: TestIssue[] = [
      {
        id: "ci-fail",
        identifier: "ENG-91",
        title: "Write ok.txt",
        description: null,
      },
    ];
    const { db, close } = await tempStore();
    const queuedSummary = await queuedSummaries(db);
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    const github = createFakeGitHub();
    const client = githubClient(layout.bare, github);
    const failedHeads = new Set<string>();
    const prompts: string[] = [];
    let sequence = 0;
    let implementRuns = 0;
    const orchestrator = attachTestWork({
      store: db,
      issues,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      publicationGitExec,
      githubForRepository: forGitHub(() => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: PRIVATE_KEY,
        client: {
          async request(req) {
            if (!isMergeReadiness(req)) return client.request(req);
            const head = (req.body as { variables: { head: string } }).variables.head;
            if (failedHeads.size > 0 && !failedHeads.has(head)) return client.request(req);
            failedHeads.add(head);
            const body = fakeMergeReadiness(head);
            body.data.repository.object.statusCheckRollup.contexts.nodes = [
              { name: "test", conclusion: "FAILURE", detailsUrl: "https://ci.example/1" },
            ];
            return { status: 200, body };
          },
        },
      })),
      launch(input) {
        sequence += 1;
        const scriptPath = path.join(layout.root, `ci-${sequence}.json`);
        const resultPath =
          input.purpose === "implement" ? path.join(layout.root, `ci-result-${sequence}.json`) : "";
        if (input.purpose === "implement") {
          implementRuns += 1;
          prompts.push(input.prompt);
        }
        const steps: FakeScript["steps"] =
          input.purpose === "implement"
            ? ask && implementRuns === 2
              ? [
                  {
                    type: "ask_team",
                    question: "Which CI fix should I use?",
                    options: ["Use the compatible fix"],
                  },
                  { type: "end" },
                ]
              : [writeOk(input.worktree, `ok-${implementRuns}\n`), { type: "end" }]
            : emptyReview().steps;
        writeFileSync(
          scriptPath,
          JSON.stringify({
            model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
            steps,
          }),
        );
        return {
          command: process.execPath,
          args: [fakeAgent, resultPath, scriptPath],
          env: process.env,
        };
      },
    });
    try {
      await orchestrator.startIssue("ci-fail");
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && !(await settled(db, "ENG-91"))) {
        if (await openQuestion(db)) {
          expect((await askedQuestions(db)).at(-1)?.body).toContain("Which CI fix should I use?");
          expect(
            (await postedTexts(db)).filter((update) => update.kind === "response"),
          ).toHaveLength(1);
          await orchestrator.answerQuestion("Use the compatible fix");
        }
        if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
      }
      expect(await stateOf(db, "ENG-91"), await debug(layout, db)).toBe("merged");
      expect(implementRuns).toBe(ask ? 3 : 2);
      expect(prompts[1]).toContain("- test (https://ci.example/1)");
      expect((await postedTexts(db)).map((update) => update.body)).not.toContain(
        "CI: `test` failed. Sent back to the agent, fix 1 of 3.",
      );
      expect(await queuedSummary()).not.toContain(
        "CI: `test` failed. Sent back to the agent, fix 1 of 3.",
      );
      expect(await queuedSummary()).toContain("ENG-91: fixing CI");
      expect((await postedTexts(db)).filter((update) => update.kind === "response")).toHaveLength(
        2,
      );
      if (ask) expect(prompts[2]).toContain("Use the compatible fix");
    } finally {
      await orchestrator.shutdown().catch(() => undefined);
      await close();
      await layout.cleanup();
    }
  },
  120_000,
);

test("a tracker rate limit during a run waits for the reset and merges instead of failing", async () => {
  const result = await runCiFix({ failRounds: 0, rateLimitFirstLaunch: true });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(1);
  expect(
    result.bodies.filter((body) => body.includes("rate-limiting")),
    result.detail,
  ).toEqual([]);
}, 120_000);
