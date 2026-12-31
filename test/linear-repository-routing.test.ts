import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { like } from "drizzle-orm";
import { FakeClock, type RepositoryBinding, type RepositoryHints } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkCommand,
  enqueueJob,
  getWorkItem,
  getWorkItemRepository,
  getWorkItemRepositoryChoiceSteps,
  FLOW_QUEUE,
  listJobs,
  listOutbox,
  refreshRepositoryCatalog,
  saveConversationSteps,
  type Db,
} from "../src/db";
import { hintedRepository, repositoryAnswer, type OrchestratorOptions } from "../src/loop";
import { findOpenQuestion } from "../src/questions";
import { workspaceDispatchPg } from "./fake-workspace";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { attachTestWork, postedTexts, startTestWork, testIssue } from "./start-work";

type SuggestionRead = NonNullable<OrchestratorOptions["sourceRepositorySuggestions"]>;
type Suggestions = Awaited<ReturnType<SuggestionRead>>;

const repositories: RepositoryBinding[] = ["one", "two", "private"].map((repo) => ({
  owner: "acme",
  repo,
  remoteUrl: `/synthetic-paws-remotes/${repo}.git`,
}));
const FOUR = { owner: "acme", repo: "four", remoteUrl: "/synthetic-paws-remotes/four.git" };

const suggestion = (repositoryFullName: string, confidence: number) => ({
  hostname: "github.com",
  repositoryFullName,
  confidence,
});

const hints = (overrides: Partial<RepositoryHints>): RepositoryHints => ({
  mentions: [],
  issueLabels: [],
  parentLabels: [],
  projectLabels: [],
  ...overrides,
});

test("repository answers select only an unambiguous offered repository", () => {
  expect(repositoryAnswer("2", repositories)).toEqual(repositories[1]!);
  expect(repositoryAnswer("acme/two", repositories)).toEqual(repositories[1]!);
  expect(repositoryAnswer("https://github.com/acme/two", repositories)).toEqual(repositories[1]!);
  expect(repositoryAnswer("TWO", repositories)).toEqual(repositories[1]!);
  for (const answer of [
    "acme/elsewhere",
    "acme/one or acme/two",
    "please use acme/two",
    "Do not use acme/one; use the first option instead.",
    "0",
    "999",
    "",
    "https://evil.test/acme/two",
  ]) {
    expect(repositoryAnswer(answer, repositories)).toBeNull();
  }
  expect(
    repositoryAnswer("two", [repositories[1]!, { ...repositories[1]!, owner: "other" }]),
  ).toBeNull();
});

async function asksForRepository(db: Db): Promise<boolean> {
  const row = await db.run((q) =>
    q.one(
      q.orm
        .select({ id: q.t.question.id })
        .from(q.t.question)
        .where(like(q.t.question.body, "Which repository%"))
        .limit(1),
    ),
  );
  return row !== undefined;
}

/* Why: The states Paws moved the issue to in its tracker. */
const trackerUpdates = async (db: Db) =>
  (await listOutbox(db))
    .filter((row) => row.target === "issue_source" && row.op === "status")
    .map((row) => (row.payload as { update: { status: string } }).update.status);

async function fixture(
  options: {
    interpretation?: {
      output: unknown;
      hang?: boolean;
      removeAccess?: string;
      breakAccess?: string;
    };
    confidence?: number;
    remote?: boolean;
  } = {},
) {
  const { db, close } = await tempStore();
  const pawsRoot = tempHome();
  const clock = new FakeClock(Date.now() + 1_000);
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const denied = new Set(["private"]);
  const unavailable = new Set<string>();
  const flaky = new Set<string>();
  const checked: string[] = [];
  const prompts: string[] = [];
  const launches: string[] = [];
  const interpreting = Promise.withResolvers<void>();
  const source = {
    hints: null as RepositoryHints | null,
    hintReads: 0,
    suggestions: [suggestion("acme/two", options.confidence ?? 0.5)] as Suggestions,
    /* Why: The repositories each read offered. */
    suggestionReads: [] as string[][],
    onSuggest: null as ((read: number) => Suggestions | null) | null,
  };
  const attach = () =>
    attachTestWork({
      store: db,
      jobs,
      outbox,
      pawsRoot,
      clock,
      ...(options.remote
        ? {
            remoteExecution: {
              agentForItem: () => {
                throw new Error("Not started in this test");
              },
            },
          }
        : {}),
      repositories: [...repositories, repositories[0]!],
      repositoryAccess: async (repository) => {
        checked.push(repository.repo);
        if (unavailable.has(repository.repo)) throw new Error("Temporary GitHub failure");
        if (flaky.has(repository.repo))
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        return !denied.has(repository.repo);
      },
      sourceRepositoryHints: async () => {
        source.hintReads += 1;
        return source.hints;
      },
      sourceRepositorySuggestions: async (_issue, candidates) => {
        source.suggestionReads.push(candidates.map((entry) => entry.repositoryFullName));
        return source.onSuggest?.(source.suggestionReads.length) ?? source.suggestions;
      },
      intakeHelper: async ({ prompt, schema, signal }) => {
        expect(existsSync(join(pawsRoot, "worktrees"))).toBe(false);
        prompts.push(prompt);
        interpreting.resolve();
        const { output, hang, removeAccess, breakAccess } = options.interpretation ?? {};
        if (removeAccess) denied.add(removeAccess);
        if (breakAccess) unavailable.add(breakAccess);
        if (hang) {
          const stopped = Promise.withResolvers<never>();
          signal.addEventListener("abort", () => stopped.reject(signal.reason), { once: true });
          return stopped.promise;
        }
        return schema.safeParse(output).data ?? null;
      },
      launch: (input) => {
        launches.push(input.purpose);
        throw new Error("Fixture stops before agent launch");
      },
    });
  let orchestrator = attach();
  let running = true;
  const item = await startTestWork(
    db,
    testIssue("ENG-1", { title: "Implement export", repository: null }),
  );
  return {
    db,
    pawsRoot,
    jobs,
    denied,
    unavailable,
    flaky,
    checked,
    clock,
    source,
    prompts,
    launches,
    interpreting: interpreting.promise,
    id: item.id,
    question: () => findOpenQuestion(db, item.sessionId),
    options: async () => (await findOpenQuestion(db, item.sessionId))?.options,
    bound: () => getWorkItemRepository(db, item.id),
    state: async () => (await getWorkItem(db, item.id))?.state,
    /* Why: Lets Paws look for the repository, as far as it gets without a person. */
    async route() {
      await orchestrator.reconcileExecution();
      await workspaceDispatchPg(db, { now: clock.now() });
      await jobs.tick();
    },
    async reply(answer: string) {
      expect(await orchestrator.answerQuestion(answer, item.sessionId)).toBe("answered");
      await jobs.tick();
    },
    answer: (answer: string) => orchestrator.answerQuestion(answer, item.sessionId),
    async stop() {
      await applyWorkCommand(
        db,
        { type: "stop", source: "dashboard", itemId: item.id, requestedAt: clock.now() },
        clock.now(),
      );
      await orchestrator.interruptItem(item.id);
    },
    async restart() {
      await orchestrator.shutdown();
      orchestrator = attach();
    },
    async shutdown() {
      running = false;
      await orchestrator.shutdown();
    },
    async close() {
      if (running) await orchestrator.shutdown();
      await close();
    },
  };
}

const choice = (repositoryFullName: string | null) => ({ repositoryFullName });

test("a natural-language repository choice survives a failed access check and restart before binding", async () => {
  const f = await fixture({
    interpretation: { output: choice("acme/two"), breakAccess: "two" },
  });
  try {
    await f.route();
    const question = (await f.question())!;
    await f.reply("Use the backend one, acme/two.");
    expect(f.prompts).toHaveLength(1);
    expect(await f.db.run((q) => getWorkItemRepositoryChoiceSteps(q, f.id))).toEqual(
      repositories[1]!,
    );
    expect(await f.bound()).toBeNull();
    expect(
      (await listJobs(f.db)).filter(
        (job) => job.queue === "run.resume" && job.status === "pending",
      ),
    ).toMatchObject([{ lastError: "Temporary GitHub failure" }]);
    expect(existsSync(join(f.pawsRoot, "worktrees"))).toBe(false);
    await f.restart();
    f.unavailable.clear();
    f.clock.advance(30_000);
    await f.route();
    expect(await f.bound()).toEqual(repositories[1]!);
    expect(f.prompts).toHaveLength(1);
    expect(question.kind).toBe("repository");
    expect(await f.question()).toBeNull();
  } finally {
    await f.close();
  }
});

test("an incomplete access scan retries without binding the surviving repository", async () => {
  const f = await fixture();
  try {
    f.unavailable.add("two");
    await f.route();
    expect(await f.state()).toBe("recovering");
    expect(await f.bound()).toBeNull();
    expect(await f.question()).toBeNull();
    expect(
      (await listJobs(f.db)).some((job) => job.status === "pending" && job.runAt > f.clock.now()),
    ).toBe(true);
    f.unavailable.clear();
    f.clock.advance(30_000);
    await f.route();
    expect(await f.options()).toHaveLength(2);
    expect(await f.bound()).toBeNull();
  } finally {
    await f.close();
  }
});

test("a transient repository access error waits out the retry backoff instead of restarting at once", async () => {
  const f = await fixture();
  try {
    f.flaky.add("two");
    await f.route();
    expect(await f.state()).toBe("recovering");
    const pending = (await listJobs(f.db)).filter(
      (job) => job.status === "pending" && job.queue !== FLOW_QUEUE,
    );
    expect(pending.map((job) => (job.payload as { reason?: string }).reason)).not.toContain(
      "follow_up",
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]!.payload).toMatchObject({ retry: 1 });
    expect(pending[0]!.runAt).toBeGreaterThan(f.clock.now());
    const checks = f.checked.length;
    await workspaceDispatchPg(f.db, { now: f.clock.now() });
    expect(await f.jobs.tick()).toBeNull();
    expect(f.checked).toHaveLength(checks);
  } finally {
    await f.close();
  }
});

test.each(["https://github.com/acme/two.git", "https://github.com/ACME/TWO.git"])(
  "a pasted clone URL %s selects the offered repository without interpretation",
  async (answer) => {
    const f = await fixture();
    try {
      await f.route();
      await f.reply(answer);
      expect(await f.bound()).toEqual(repositories[1]!);
      expect(f.prompts).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

test("an obsolete merge job cannot bind a repository while a repository answer is pending", async () => {
  const f = await fixture();
  try {
    await f.route();
    await enqueueJob(f.db, {
      queue: "github.merge",
      payload: { itemId: f.id },
      now: f.clock.now(),
    });
    await f.jobs.tick();
    expect(await f.bound()).toBeNull();
    await f.reply("acme/two");
    expect(await f.bound()).toEqual(repositories[1]!);
  } finally {
    await f.close();
  }
});

test("ambiguous configured repositories ask before any worktree or further word to the tracker", async () => {
  const f = await fixture({ interpretation: { output: choice("acme/two") } });
  try {
    await f.route();
    const question = (await f.question())!;
    expect(question.kind).toBe("repository");
    expect(question.options).toEqual([
      "https://github.com/acme/two",
      "https://github.com/acme/one",
    ]);
    expect(await f.state()).toBe("awaiting_input");
    expect(f.checked).toEqual(["one", "two", "private"]);
    const offered = ["acme/one", "acme/two"];
    expect(f.source.suggestionReads).toEqual([offered, offered, offered]);
    expect(f.prompts).toEqual([]);
    expect(f.launches).toEqual([]);
    expect(await trackerUpdates(f.db)).toEqual(["started"]);
    expect(existsSync(join(f.pawsRoot, "worktrees"))).toBe(false);
    expect(await f.answer("please use acme/two")).toBe("answered");
    expect(
      (await listJobs(f.db)).some((job) => job.queue === "run.resume" && job.status === "pending"),
    ).toBe(true);
    await f.restart();
    await f.jobs.tick();
    expect(await f.bound()).toEqual(repositories[1]!);
  } finally {
    await f.close();
  }
});

test.each(["acme/elsewhere", "acme/private", "acme/two"])(
  "invalid or inaccessible answer %s asks again",
  async (answer) => {
    const f = await fixture();
    try {
      await f.route();
      const before = (await f.question())!;
      if (answer === "acme/two") f.denied.add("two");
      await f.reply(answer);
      const after = (await f.question())!;
      expect(after.id).not.toBe(before.id);
      expect(await f.bound()).toBeNull();
      expect(f.prompts).toEqual([]);
      expect(f.launches).toEqual([]);
      if (answer === "acme/two") expect(after.options).toEqual(["https://github.com/acme/one"]);
    } finally {
      await f.close();
    }
  },
);

test.each([
  { output: choice("acme/one"), selected: true },
  { output: choice(null), selected: false },
  { output: choice("acme/private"), selected: false },
  { output: choice("acme/elsewhere"), selected: false },
  { output: "probably the second", selected: false },
])(
  "natural-language repository answers remain constrained to accessible offered choices: $output",
  async ({ output, selected }) => {
    const f = await fixture({ interpretation: { output } });
    try {
      await f.route();
      const question = (await f.question())!;
      expect(await f.answer("Use the second option, the frontend one.")).toBe("answered");
      await f.restart();
      await f.jobs.tick();
      expect(f.prompts).toHaveLength(1);
      const prompt = f.prompts[0]!;
      expect(prompt).toContain("Use the second option, the frontend one.");
      expect(prompt).toContain('"offeredOptions":["acme/two","acme/one"]');
      expect(prompt).not.toContain("acme/private");
      expect(await f.bound()).toEqual(selected ? repositories[0]! : null);
      if (!selected) {
        expect((await f.question())?.id).not.toBe(question.id);
        expect(await f.state()).toBe("awaiting_input");
        expect(existsSync(join(f.pawsRoot, "worktrees"))).toBe(false);
        expect(await trackerUpdates(f.db)).toEqual(["started"]);
      }
    } finally {
      await f.close();
    }
  },
);

test.each([
  "Do not use acme/one; use the first option instead.",
  "Do not use acme/private; use the first option instead.",
  "Use the first option, the frontend/backend repository.",
])(
  "repository prose is interpreted without treating every named path as a choice: %s",
  async (reply) => {
    const f = await fixture({ interpretation: { output: choice("acme/two") } });
    try {
      await f.route();
      await f.reply(reply);
      expect(f.prompts).toHaveLength(1);
      expect(f.prompts[0]).toContain(reply);
      expect(await f.bound()).toEqual(repositories[1]!);
    } finally {
      await f.close();
    }
  },
);

test("an inaccessible original option is not renumbered into a different repository", async () => {
  const f = await fixture({ interpretation: { output: choice("acme/two") } });
  try {
    await f.route();
    f.denied.add("two");
    await f.reply("Use the first option.");
    expect(await f.bound()).toBeNull();
    expect(await f.options()).toEqual(["https://github.com/acme/one"]);
    expect(f.prompts[0]).toContain('"offeredOptions":["acme/two","acme/one"]');
    expect(f.prompts[0]).toContain('"accessibleCandidates":["acme/one"]');
    expect(await trackerUpdates(f.db)).toEqual(["started"]);
  } finally {
    await f.close();
  }
});

test("access removed during interpretation prevents binding and asks with the remaining choices", async () => {
  const f = await fixture({
    interpretation: { output: choice("acme/one"), removeAccess: "one" },
  });
  try {
    await f.route();
    await f.reply("Use the second option.");
    expect(f.prompts).toHaveLength(1);
    expect(await f.bound()).toBeNull();
    expect(await f.options()).toEqual(["https://github.com/acme/two"]);
    expect(existsSync(join(f.pawsRoot, "worktrees"))).toBe(false);
    expect(await trackerUpdates(f.db)).toEqual(["started"]);
  } finally {
    await f.close();
  }
});

test("Stop interrupts repository interpretation before any binding or repository access", async () => {
  const f = await fixture({ interpretation: { output: choice("acme/one"), hang: true } });
  let pending: Promise<unknown> | undefined;
  try {
    await f.route();
    expect(await f.answer("Use the frontend one.")).toBe("answered");
    pending = f.jobs.tick();
    await f.interpreting;
    const checks = f.checked.length;
    await f.stop();
    await pending;
    expect(f.checked).toHaveLength(checks);
    expect(await f.bound()).toBeNull();
    expect(await f.state()).toBe("cancelled");
    expect(existsSync(join(f.pawsRoot, "worktrees"))).toBe(false);
  } finally {
    await pending;
    await f.close();
  }
}, 15000);

test("a persisted cleanup fence prevents another repository interpreter or selection", async () => {
  const f = await fixture();
  try {
    await f.db.run((q) => saveConversationSteps(q, f.id, "[]", null, true));
    await f.route();
    expect(f.checked).toEqual([]);
    expect(f.prompts).toEqual([]);
    expect(f.launches).toEqual([]);
    expect(await f.question()).toBeNull();
    expect(await f.bound()).toBeNull();
    await expect(f.shutdown()).rejects.toThrow("cleanup could not be verified");
  } finally {
    await f.close();
  }
});

const workingIn = async (db: Db) =>
  (await postedTexts(db, "thought"))
    .map(({ body }) => body)
    .filter((body) => body.startsWith("Working in"));

test("a confident suggestion binds the repository without a question", async () => {
  const f = await fixture({ confidence: 0.95 });
  try {
    await f.route();
    expect(await asksForRepository(f.db)).toBe(false);
    expect(await f.bound()).toEqual(repositories[1]!);
    expect(await workingIn(f.db)).toEqual(["Working in acme/two."]);
  } finally {
    await f.close();
  }
});

test("on a runner the repository binds without a second start line", async () => {
  const f = await fixture({ confidence: 0.95, remote: true });
  try {
    await f.route();
    expect(await f.bound()).toEqual(repositories[1]!);
    expect(await workingIn(f.db)).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a failed suggestion read is retried before asking", async () => {
  const f = await fixture({ confidence: 0.95 });
  try {
    f.source.onSuggest = (read) => {
      if (read === 1) throw new Error("The tracker limits requests");
      return null;
    };
    await f.route();
    expect(f.source.suggestionReads.length).toBeGreaterThan(1);
    expect(await asksForRepository(f.db)).toBe(false);
    expect(await f.bound()).toEqual(repositories[1]!);
  } finally {
    await f.close();
  }
});

test("a retried repository selection reuses the suggestions it already read", async () => {
  const f = await fixture({ confidence: 0.95 });
  try {
    f.source.onSuggest = (read) => {
      if (read === 3) f.unavailable.add("two");
      return null;
    };
    await f.route();
    expect(await f.bound()).toBeNull();
    expect(f.source.suggestionReads).toHaveLength(3);
    f.unavailable.clear();
    f.clock.advance(30_000);
    await f.route();
    expect(await f.bound()).toEqual(repositories[1]!);
    expect(f.source.suggestionReads).toHaveLength(3);
  } finally {
    await f.close();
  }
});

test("noisy suggestions are sampled and the best clear leader binds", async () => {
  const f = await fixture();
  try {
    const answers = [
      [suggestion("acme/one", 0.58)],
      [suggestion("acme/two", 0.7), suggestion("acme/one", 0.58)],
      [suggestion("acme/one", 0.58)],
    ];
    f.source.onSuggest = () => answers.shift()!;
    await f.route();
    expect(await asksForRepository(f.db)).toBe(false);
    expect(await f.bound()).toEqual(repositories[1]!);
    expect(answers).toEqual([]);
  } finally {
    await f.close();
  }
});

const listFour = (db: Db) =>
  refreshRepositoryCatalog(db, async () => [{ ...FOUR, defaultBranch: "main" }]);

test("close suggestions ask with the top three repositories", async () => {
  const f = await fixture();
  try {
    f.denied.delete("private");
    f.source.suggestions = [suggestion("acme/two", 0.85), suggestion("acme/one", 0.8)];
    await listFour(f.db);
    await f.route();
    expect(await f.options()).toEqual([
      "https://github.com/acme/two",
      "https://github.com/acme/one",
      "https://github.com/acme/private",
    ]);
    expect(f.source.suggestionReads[0]).toContain("acme/four");
  } finally {
    await f.close();
  }
});

test("a repository the app can access is chosen from a suggestion without configuring it", async () => {
  const f = await fixture();
  try {
    await listFour(f.db);
    f.source.suggestions = [suggestion("acme/four", 0.95)];
    await f.route();
    expect(await asksForRepository(f.db)).toBe(false);
    expect(f.source.suggestionReads[0]).toEqual(["acme/one", "acme/two", "acme/four"]);
    expect(await f.bound()).toEqual(FOUR);
    expect(f.checked).toEqual(["one", "two", "private", "four"]);
    expect(await workingIn(f.db)).toEqual(["Working in acme/four."]);
  } finally {
    await f.close();
  }
});

test("a repository the app can access is chosen from the issue's label without configuring it", async () => {
  const f = await fixture();
  try {
    await listFour(f.db);
    f.source.hints = hints({ issueLabels: ["acme/four"] });
    f.source.suggestions = [];
    await f.route();
    expect(await asksForRepository(f.db)).toBe(false);
    expect(await f.bound()).toEqual(FOUR);
    expect(f.source.suggestionReads).toEqual([]);
    expect(await workingIn(f.db)).toEqual(["Working in acme/four."]);
  } finally {
    await f.close();
  }
});

test("repository hints follow mention, issue, parent, then project precedence", () => {
  const [one, two, third] = repositories as [
    RepositoryBinding,
    RepositoryBinding,
    RepositoryBinding,
  ];
  expect(hintedRepository(repositories, hints({}))).toBeNull();
  expect(
    hintedRepository(
      repositories,
      hints({ mentions: ["acme/one", "ACME/Two"], issueLabels: ["acme/private"] }),
    ),
  ).toEqual({ bind: two });
  expect(
    hintedRepository(
      repositories,
      hints({
        issueLabels: ["acme/private"],
        parentLabels: ["acme/one"],
        projectLabels: ["acme/two"],
      }),
    ),
  ).toEqual({ bind: third });
  expect(
    hintedRepository(
      repositories,
      hints({ parentLabels: ["acme/one"], projectLabels: ["acme/two"] }),
    ),
  ).toEqual({ bind: one });
  expect(hintedRepository(repositories, hints({ projectLabels: ["acme/two"] }))).toEqual({
    bind: two,
  });
  expect(hintedRepository(repositories, hints({ issueLabels: ["acme/two", "acme/one"] }))).toEqual({
    ask: [two, one],
  });
  expect(
    hintedRepository(
      repositories,
      hints({ mentions: ["acme/missing"], projectLabels: ["acme/one"] }),
    ),
  ).toEqual({ bind: one });
});

test("a repository label on the issue binds without asking or reading suggestions", async () => {
  const f = await fixture();
  try {
    f.source.hints = hints({ issueLabels: ["acme/one"], projectLabels: ["acme/two"] });
    await f.route();
    expect(await asksForRepository(f.db)).toBe(false);
    expect(await f.bound()).toEqual(repositories[0]!);
    expect(f.source.suggestionReads).toEqual([]);
    expect(f.checked).toContain("one");
  } finally {
    await f.close();
  }
});

test("a lone labelled repository that loses access fails instead of asking with no options", async () => {
  const f = await fixture({
    interpretation: { output: choice("acme/one"), removeAccess: "two" },
  });
  try {
    f.source.hints = hints({ issueLabels: ["acme/one", "acme/two"] });
    await f.route();
    expect(await f.options()).toHaveLength(2);
    f.denied.add("one");
    await f.reply("The backend one.");
    expect(f.prompts).toHaveLength(1);
    expect(await f.bound()).toBeNull();
    expect(await f.question()).toBeNull();
    expect(await f.state()).toBe("failed");
  } finally {
    await f.close();
  }
});

test("two repository labels on the issue ask with just those repositories", async () => {
  const f = await fixture({ confidence: 0.95 });
  try {
    f.denied.delete("private");
    f.source.hints = hints({ issueLabels: ["acme/private", "acme/one"] });
    await f.route();
    expect(await f.options()).toEqual([
      "https://github.com/acme/private",
      "https://github.com/acme/one",
    ]);
  } finally {
    await f.close();
  }
});

test("a repository hint naming an inaccessible repository falls back to suggestions", async () => {
  const f = await fixture({ confidence: 0.95 });
  try {
    f.source.hints = hints({ issueLabels: ["acme/private"] });
    await f.route();
    expect(await f.bound()).toEqual(repositories[1]!);
  } finally {
    await f.close();
  }
});

test("suggestions break a tie between two repository labels", async () => {
  const f = await fixture();
  try {
    f.denied.delete("private");
    f.source.hints = hints({ issueLabels: ["acme/private", "acme/one"] });
    f.source.suggestions = [suggestion("acme/one", 0.9), suggestion("acme/two", 0.95)];
    await f.route();
    expect(await asksForRepository(f.db)).toBe(false);
    expect(await f.bound()).toEqual(repositories[0]!);
    expect(f.source.suggestionReads[0]).toEqual(["acme/private", "acme/one"]);
  } finally {
    await f.close();
  }
});
