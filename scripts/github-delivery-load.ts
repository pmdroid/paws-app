import { createHmac } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { count } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  beginImplementRun,
  bindWorkItemRepository,
  DEFAULT_PULL_FEEDBACK_WAIT,
  enterMergeQueue,
  insertQueuedItem,
  joinMergeQueue,
  openPawsStore,
  recordItemPullRequest,
  type Db,
  type Q,
  type Steps,
} from "../src/db";
import { handleGitHubWebhook } from "../src/github";
import { acceptGitHubDelivery, worktreeBranch, type PullCommentFilter } from "../src/loop";
import { pgliteServer, sqlRows } from "../test/pglite";

const SECRET = "github-delivery-load-test";
const ITEM_COUNT = 50;
const REQUEST_TIMEOUT_MS = 8_000;
const DB_TIMEOUT_MS = 8_000;
const EVENT_COUNTS = {
  check_run: 120,
  status: 30,
  push: 20,
  pull_request: 20,
  issue_comment: 10,
} as const;
type Event = keyof typeof EVENT_COUNTS;
type Delivery = { deliveryId: string; event: Event; payload: string };

function target(number: number) {
  const id = `LOAD-${number}`;
  const branch = worktreeBranch({
    id,
    linearIdentifier: id,
    linearIssueId: id,
    taskKey: null,
    continuesBranch: null,
  });
  const repository = {
    id: number,
    name: `repo-${number}`,
    full_name: `delivery-load/repo-${number}`,
    owner: { login: "delivery-load" },
    default_branch: "main",
  };
  return {
    id,
    branch,
    repository,
    head: number.toString(16).padStart(40, "0"),
    pullNumber: number,
  };
}

export function* deliveries(seed: number): Generator<Delivery, never> {
  let state = seed >>> 0;
  let sequence = 0;
  const randomInt = (bound: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * bound);
  };
  const mix = (Object.keys(EVENT_COUNTS) as Event[]).flatMap((event) =>
    Array.from({ length: EVENT_COUNTS[event] }, (_, index) => ({
      event,
      matched: index < EVENT_COUNTS[event] / 10,
    })),
  );
  for (;;) {
    for (let i = mix.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [mix[i], mix[j]] = [mix[j]!, mix[i]!];
    }
    for (const { event, matched } of mix) {
      const deliveryNumber = ++sequence;
      const number = matched ? 1 + randomInt(ITEM_COUNT) : ITEM_COUNT + deliveryNumber;
      const { repository, branch, head, pullNumber } = target(number);
      const fields = {
        check_run: {
          action: "completed",
          check_run: {
            head_sha: head,
            conclusion: "failure",
            app: { slug: "github-actions" },
            check_suite: { id: deliveryNumber, head_branch: branch },
          },
        },
        status: { state: "success", sha: head, branches: [{ name: branch }] },
        push: { ref: "refs/heads/main", after: head },
        pull_request: {
          action: "synchronize",
          pull_request: {
            number: pullNumber,
            head: { ref: branch, sha: head, repo: repository },
            base: { ref: "main" },
          },
          sender: { login: "load-user", type: "User" },
        },
        issue_comment: {
          action: "created",
          issue: { number: pullNumber, pull_request: {} },
          comment: { id: deliveryNumber, body: "Please review", user: { login: "load-user" } },
        },
      };
      yield {
        deliveryId: `github-delivery-load-${deliveryNumber}`,
        event,
        payload: JSON.stringify({ repository, ...fields[event] }),
      };
    }
  }
}

function callCounts() {
  return { run: 0, transaction: 0, commentWait: 0, appId: 0, ignoredComments: 0 };
}

type Sample = { status: number | "timeout" | "network_error"; ms: number };

async function bounded<T>(work: Promise<T>, phase: string, ms = DB_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${phase}`)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export function summarizeStep(
  rate: number,
  seconds: number,
  samples: readonly Sample[],
  calls: ReturnType<typeof callCounts>,
  githubDeliveryRows: number | null,
) {
  const non200: Record<string, number> = {};
  for (const { status } of samples) {
    if (status !== 200) non200[status] = (non200[status] ?? 0) + 1;
  }
  const sent = samples.length;
  const times = samples.map(({ ms }) => ms).sort((a, b) => a - b);
  const percentile = (fraction: number) => times[Math.ceil(sent * fraction) - 1] ?? 0;
  const p95 = percentile(0.95);
  const perDelivery = (total: number) => (sent ? total / sent : 0);
  return {
    rate,
    seconds,
    sent,
    non200,
    responseMs: { p50: percentile(0.5), p95, max: percentile(1) },
    callsPerDelivery: {
      run: perDelivery(calls.run),
      transaction: perDelivery(calls.transaction),
      commentWait: perDelivery(calls.commentWait),
      appId: perDelivery(calls.appId),
      ignoredComments: perDelivery(calls.ignoredComments),
    },
    githubDeliveryRows,
    passed: githubDeliveryRows !== null && Object.keys(non200).length === 0 && p95 < 1_000,
  };
}

async function seedStore(db: Db) {
  const now = Date.now();
  for (let number = 1; number <= ITEM_COUNT; number++) {
    const { id, repository, branch, head, pullNumber } = target(number);
    await insertQueuedItem(db, { id, now, branchName: branch });
    await bindWorkItemRepository(db, id, {
      owner: repository.owner.login,
      repo: repository.name,
      remoteUrl: `https://github.com/${repository.full_name}.git`,
    });
    await beginImplementRun(db, id, now);
    if (number <= 20) {
      await enterMergeQueue(db, id, {
        phase: "merge_queue",
        baseSha: "0".repeat(40),
        wipCommit: head,
      });
      await joinMergeQueue(db, { itemId: id, repository: repository.full_name, now });
    }
    await recordItemPullRequest(db, {
      itemId: id,
      pullNumber,
      pullUrl: `https://github.com/${repository.full_name}/pull/${pullNumber}`,
      openedAt: now,
      published: { head, line: "" },
    });
    if (number <= 30) {
      const merge = number <= 20;
      await db.run((q) =>
        q.exec(
          q.orm.insert(q.t.job).values({
            queue: merge ? JOB_KIND.merge : JOB_KIND.reverify,
            status: merge ? "pending" : "running",
            payload: merge ? { itemId: id, head } : { itemId: id, ciWake: { head } },
            createdAt: now,
            runAt: now + 900_000,
          }),
        ),
      );
    }
  }
}

async function send(url: URL, delivery: Delivery): Promise<Sample> {
  const signature = createHmac("sha256", SECRET).update(delivery.payload).digest("hex");
  const started = performance.now();
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let status: Sample["status"];
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": delivery.deliveryId,
        "x-github-event": delivery.event,
        "x-hub-signature-256": `sha256=${signature}`,
      },
      body: delivery.payload,
      signal,
    });
    await response.arrayBuffer();
    status = response.status;
  } catch {
    status = signal.aborted ? "timeout" : "network_error";
  }
  return { status, ms: performance.now() - started };
}

async function runStep(
  db: Db,
  rate: number,
  seconds: number,
  sequence: ReturnType<typeof deliveries>,
) {
  const calls = callCounts();
  const comments: PullCommentFilter = {
    commentWait() {
      calls.commentWait++;
      return DEFAULT_PULL_FEEDBACK_WAIT;
    },
    async appId() {
      calls.appId++;
      return null;
    },
    appLogin: () => null,
    ignoredComments() {
      calls.ignoredComments++;
      return { bots: [], markers: [] };
    },
  };
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
      const store = new Proxy(db, {
        get(original, key, receiver) {
          if (key !== "run" && key !== "transaction") return Reflect.get(original, key, receiver);
          return <T>(body: (q: Q) => Steps<T>) => {
            signal.throwIfAborted();
            calls[key]++;
            return original[key](function* (q) {
              signal.throwIfAborted();
              const result = yield* body(q);
              signal.throwIfAborted();
              return result;
            });
          };
        },
      });
      return handleGitHubWebhook(request, SECRET, {
        accept: (delivery) =>
          acceptGitHubDelivery(store, delivery, Date.now(), comments, undefined, () => null),
      });
    },
  });
  const pending: Promise<Sample>[] = [];
  const started = performance.now();
  const end = started + seconds * 1_000;
  let samples: Sample[];
  try {
    for (let i = 0; i < rate * seconds; i++) {
      const wait = started + (i * 1_000) / rate - performance.now();
      if (wait > 0) await Bun.sleep(wait);
      if (performance.now() >= end) break;
      pending.push(send(listener.url, sequence.next().value));
    }
    samples = await Promise.all(pending);
  } finally {
    await listener.stop(true);
  }
  const rows = await bounded(
    db.run((q) => q.one(q.orm.select({ total: count() }).from(q.t.githubDelivery))),
    "delivery row count",
  ).catch(() => null);
  return summarizeStep(rate, seconds, samples, calls, rows?.total ?? null);
}

function markdown(database: string, steps: ReturnType<typeof summarizeStep>[]) {
  return [
    "# GitHub delivery load",
    "",
    `Database: ${database}. Row counts are cumulative across steps.`,
    "",
    "| Target/s | Seconds | Sent | Non-200 | p50 ms | p95 ms | Max ms | Run/delivery | Transaction/delivery | commentWait/delivery | appId/delivery | ignoredComments/delivery | Rows | Result |",
    "| ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ...steps.map((step) => {
      const { p50, p95, max } = step.responseMs;
      const { run, transaction, commentWait, appId, ignoredComments } = step.callsPerDelivery;
      const errors =
        Object.entries(step.non200)
          .map(([status, total]) => `${status}: ${total}`)
          .join(", ") || "none";
      const timings = [p50, p95, max].map((ms) => ms.toFixed(2));
      const calls = [run, transaction, commentWait, appId, ignoredComments].map((n) =>
        n.toFixed(3),
      );
      return `| ${[step.rate, step.seconds, step.sent, errors, ...timings, ...calls, step.githubDeliveryRows ?? "unavailable", step.passed ? "PASS" : "FAIL"].join(" | ")} |`;
    }),
    "",
  ].join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      steps: { type: "string", default: "10,50,100" },
      seconds: { type: "string", default: "20" },
      out: { type: "string", default: process.env.PAWS_EVIDENCE_DIR ?? "capacity-report" },
    },
  });
  const rates = values.steps.split(",").map(Number);
  const seconds = Number(values.seconds);
  const positiveInteger = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (!rates.every(positiveInteger) || !positiveInteger(seconds) || !values.out) {
    throw new Error("Use positive integers for --steps and --seconds and a directory for --out");
  }
  const seed = 3505;
  const sequence = deliveries(seed);
  const configuredUrl = process.env.PAWS_TEST_DATABASE_URL;
  const url = configuredUrl ? new URL(configuredUrl) : null;
  const database = url ? "PostgreSQL" : "PGlite socket";
  url?.searchParams.set("statement_timeout", String(DB_TIMEOUT_MS));
  url?.searchParams.set("idle_in_transaction_session_timeout", String(DB_TIMEOUT_MS));
  const opened = await bounded(
    url
      ? openPawsStore({ url: url.href, pgliteDir: "" })
      : pgliteServer({}, { maxConnections: 32 }),
    "database startup",
    60_000,
  );
  const steps: ReturnType<typeof summarizeStep>[] = [];
  try {
    if (!url)
      await bounded(
        sqlRows(opened.store, `SET statement_timeout = ${DB_TIMEOUT_MS}`),
        "database settings",
      );
    await bounded(seedStore(opened.store), "database seeding", 60_000);
    for (const rate of rates) steps.push(await runStep(opened.store, rate, seconds, sequence));
  } finally {
    await bounded(opened.close(), "database shutdown").catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  }
  await mkdir(values.out, { recursive: true });
  const json = resolve(values.out, "github-deliveries.json");
  const md = resolve(values.out, "github-deliveries.md");
  await writeFile(json, `${JSON.stringify({ database, seed, steps }, null, 2)}\n`);
  await writeFile(md, markdown(database, steps));
  console.log(`Wrote ${json} and ${md}`);
  return Number(Boolean(process.exitCode) || steps.some((step) => !step.passed));
}

if (import.meta.main) process.exit(await main());
