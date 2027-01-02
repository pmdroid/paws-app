import { describe, expect, test } from "bun:test";
import {
  createFakeMergeQueue,
  fakeMergeReadiness,
  fakeRequiredChecks,
  type FakeCheckContext,
  type GitHubClient,
} from "../../packages/plugin-github/src/github";
import { gitHubRepository } from "../../packages/plugin-github/src/host";
import { githubQueueLine } from "../../src/core";
import { mergeThroughHostQueue } from "../../src/merge/host-queue";
import type { StateLane } from "../../src/merge/result";
import type { ChangeState, CodeHost, HostMergeQueue, QueueEntry } from "../../src/plugins";
import { BASE, changeState, HEAD, hostCheck, known, stubHost, unread } from "./change-state";
import { pullAnswer } from "./pull-answers";

const change = { repository: "acme/platform", number: 7 };

function laneOn(host: CodeHost): StateLane {
  return {
    host,
    change,
    signal: new AbortController().signal,
    now: () => Date.now(),
    sleep: async () => {},
    isCancelled: async () => false,
  };
}

const failed = { name: "test", conclusion: "FAILURE", detailsUrl: "https://ci.example/1" };
const running = { name: "test", conclusion: null, detailsUrl: null };

function onGitHub(
  options: { branches?: string[]; checks?: FakeCheckContext[]; mergedAs?: string } = {},
) {
  const queue = createFakeMergeQueue({
    ...(options.branches ? { branches: options.branches } : {}),
    headOf: () => HEAD,
    ahead: 1,
  });
  const client: GitHubClient = {
    async request(request) {
      const answered = await queue.respond(request);
      if (answered) return answered;
      if (request.path === "/graphql") {
        const { variables } = request.body as { variables: { head?: string } };
        if (variables.head === undefined)
          return {
            status: 200,
            body: { data: { repository: { pullRequest: { reviewDecision: null } } } },
          };
        const body = fakeMergeReadiness(HEAD);
        if (options.checks)
          body.data.repository.object.statusCheckRollup.contexts.nodes = options.checks;
        return { status: 200, body };
      }
      const pull = { owner: "acme", repo: "platform", number: 7, head: HEAD, main: BASE };
      return (
        pullAnswer(request.path, { ...pull, branch: "paws/ENG-7" }) ??
        fakeRequiredChecks(request) ?? { status: 404, body: {} }
      );
    },
  };
  const repository = {
    owner: "acme",
    repo: "platform",
    remoteUrl: "https://github.com/acme/platform",
  };
  const lane = laneOn(
    gitHubRepository(
      {
        appId: "",
        installationId: "",
        privateKeyPem: "",
        client,
        tokenProvider: { mode: "token", tokenFor: async () => "synthetic-token" },
      },
      repository,
    ).host,
  );
  const pass = (queued: boolean, beforeEnqueue = async () => new AbortController().signal) =>
    mergeThroughHostQueue(lane, HEAD, { queued, beforeEnqueue });
  return { queue, pass };
}

describe("the merge queue on GitHub", () => {
  test("queues a pull request once its own checks pass, then reports the merge", async () => {
    const { queue, pass } = onGitHub();
    expect(await pass(false)).toEqual({ outcome: "queued", position: 2 });
    expect(queue.enqueued).toEqual([{ pullRequestId: "PR_7", head: HEAD }]);
    queue.move(7, 1, "AWAITING_CHECKS");
    expect(await pass(true)).toEqual({ outcome: "queued", position: 1 });
    queue.merge(7, "c".repeat(40));
    expect(await pass(true)).toEqual({ outcome: "merged", sha: "c".repeat(40) });
    expect(queue.enqueued).toHaveLength(1);
  });

  test("waits for the pull request's own checks before queueing", async () => {
    const { queue, pass } = onGitHub({ checks: [running] });
    expect((await pass(false)).outcome).toBe("checks_pending");
    expect(queue.enqueued).toEqual([]);
  });

  test("a check Paws can't read keeps the pull request out of the queue", async () => {
    const passed = { name: "test", conclusion: "SUCCESS", detailsUrl: null };
    for (const entry of [null, { conclusion: "FAILURE", detailsUrl: null }]) {
      const { queue, pass } = onGitHub({ checks: [passed, entry] });
      expect((await pass(false)).outcome).toBe("unreadable");
      expect(queue.enqueued).toEqual([]);
    }
  });

  test("a failing check of its own is reported before queueing", async () => {
    const { queue, pass } = onGitHub({ checks: [failed] });
    expect(await pass(false)).toMatchObject({
      outcome: "ci_failed",
      failedChecks: [{ name: "test", url: "https://ci.example/1" }],
    });
    expect(queue.enqueued).toEqual([]);
  });

  test("the last step before queueing runs only for a green pull request", async () => {
    for (const options of [{ checks: [running] }, { checks: [failed] }, {}]) {
      const { queue, pass } = onGitHub(options);
      let ready = 0;
      const result = await pass(false, async () => {
        expect(queue.enqueued).toHaveLength(0);
        ready++;
        return new AbortController().signal;
      });
      expect(ready).toBe(result.outcome === "queued" ? 1 : 0);
    }
  });

  test("a removal is reported once Paws saw the pull request queued", async () => {
    const { queue, pass } = onGitHub();
    await pass(false);
    queue.remove(7, "FAILED_CHECKS");
    expect(await pass(true)).toMatchObject({
      outcome: "removed",
      removal: { cause: "failed", reason: "FAILED_CHECKS" },
    });
    queue.remove(7, "MANUAL", "octocat");
    expect(await pass(true)).toMatchObject({
      outcome: "removed",
      removal: { cause: "person", reason: "MANUAL" },
    });
    expect(queue.enqueued).toHaveLength(1);
  });

  test("an earlier removal does not stop a later pass from queueing again", async () => {
    const { queue, pass } = onGitHub();
    queue.remove(7, "FAILED_CHECKS");
    expect((await pass(false)).outcome).toBe("queued");
    expect(queue.enqueued).toHaveLength(1);
  });

  test("a repository without a merge queue is reported, not queued", async () => {
    const { queue, pass } = onGitHub({ branches: [] });
    expect((await pass(false)).outcome).toBe("no_queue");
    expect(queue.enqueued).toEqual([]);
  });
});

const queueRules = known({ upToDate: false, queue: true, requiredChecks: ["test"] });

function onAnyHost(
  options: {
    parts?: Partial<ChangeState>;
    entry?: QueueEntry;
    entered?: Awaited<ReturnType<HostMergeQueue["enter"]>>;
    withoutQueue?: true;
    queued?: true;
  } = {},
) {
  const entered: { head: string }[] = [];
  const mergeQueue: HostMergeQueue = {
    read: async () => known(options.entry ?? { state: "not_queued" }),
    enter: async ({ head }) => {
      entered.push({ head });
      return options.entered ?? known({ state: "queued", position: 1 });
    },
    leave: async () => known({ state: "not_queued" }),
  };
  const state = changeState({ rules: queueRules, ...options.parts });
  const host = stubHost({
    state: async () => ({ outcome: "ready", state }),
    ...(options.withoutQueue ? {} : { mergeQueue }),
  });
  let ready = 0;
  const pass = () =>
    mergeThroughHostQueue(laneOn(host), HEAD, {
      queued: options.queued ?? false,
      beforeEnqueue: async () => (ready++, new AbortController().signal),
    });
  return { entered, pass, readied: () => ready };
}

describe("the merge queue on any code host", () => {
  test("a green change with every part known joins the queue at its exact commit", async () => {
    const { entered, pass } = onAnyHost();
    expect(await pass()).toEqual({ outcome: "queued", position: 1 });
    expect(entered).toEqual([{ head: HEAD }]);
  });

  test.each([
    "checks",
    "missingRuns",
    "baseChecks",
    "review",
    "merges",
    "behindBase",
    "openThreads",
    "rules",
  ] as const)("nothing joins the queue while %s can't be read", async (part) => {
    const { entered, pass, readied } = onAnyHost({ parts: { [part]: unread } });
    expect((await pass()).outcome).toBe(part === "merges" ? "checks_pending" : "unreadable");
    expect(entered).toEqual([]);
    expect(readied()).toBe(0);
  });

  test.each([
    ["a review it needs", { review: known("required") }, "review"],
    ["changes someone asked for", { review: known("changes_requested") }, "review"],
    ["a conflict", { merges: known("conflict") }, "conflict"],
    ["a required check that never reported", { checks: known([hostCheck("lint", "passed")]) }, ""],
    ["a queued check", { checks: known([hostCheck("test", "queued")]) }, ""],
    ["a check in an unknown state", { checks: known([hostCheck("test", "unknown")]) }, ""],
  ] as [string, Partial<ChangeState>, string][])(
    "%s keeps the change out of the queue",
    async (_name, parts, outcome) => {
      const { entered, pass } = onAnyHost({ parts });
      expect((await pass()).outcome).toBe((outcome || "checks_pending") as "review");
      expect(entered).toEqual([]);
    },
  );

  test("a host that requires a queue but can't use one says so and doesn't merge", async () => {
    const { pass, readied } = onAnyHost({ withoutQueue: true });
    expect(await pass()).toEqual({
      outcome: "blocked",
      message:
        "main in acme/platform merges only through a merge queue, and Paws can't use merge queues on this code host.",
    });
    expect(readied()).toBe(0);
  });

  test("a host without a merge queue can't say that a change seen in one is out", async () => {
    const parts = { rules: known({ upToDate: false, queue: false, requiredChecks: ["test"] }) };
    const alone = onAnyHost({ withoutQueue: true, parts });
    expect((await alone.pass()).outcome).toBe("no_queue");
    const seen = onAnyHost({ withoutQueue: true, parts, queued: true });
    expect((await seen.pass()).outcome).toBe("unreadable");
    expect(seen.readied()).toBe(0);
  });

  test("an entry whose answer was lost is read again, not entered twice", async () => {
    const first = onAnyHost({ entered: unread });
    expect((await first.pass()).outcome).toBe("unreadable");
    const later = onAnyHost({ entry: { state: "queued", position: 3 } });
    expect(await later.pass()).toEqual({ outcome: "queued", position: 3 });
    expect(later.entered).toEqual([]);
  });

  const words = [
    "could not read the refused pull request, approving review required",
    "Andere Worte.",
  ];
  test.each(words)(
    "the code decides what a closed queue means, not the words: %s",
    async (said) => {
      const answer = async (entered: Awaited<ReturnType<HostMergeQueue["enter"]>>) =>
        (await onAnyHost({ entered }).pass()).outcome;
      expect(await answer({ known: false, reason: said })).toBe("unreadable");
      const refused = { state: "refused", message: said, said } as const;
      expect(await answer(known({ ...refused, why: "other" }))).toBe("blocked");
      expect(await answer(known({ ...refused, why: "review" }))).toBe("review");
    },
  );
});

test("describes the queue position", () => {
  expect(githubQueueLine("acme/platform", 2)).toBe(
    "Second in the acme/platform GitHub merge queue.",
  );
  expect(githubQueueLine("acme/platform", 12)).toBe(
    "Number 12 in the acme/platform GitHub merge queue.",
  );
  expect(githubQueueLine("acme/platform", null)).toBe("In the acme/platform GitHub merge queue.");
});
