import { TERMINAL_WORK_ITEM_STATES } from "../../src/core";
import type { Db } from "../../src/db";
import { pawsRecords } from "./facts";
import type { PublicRepository } from "./github";
import { itemOfIssue } from "./linear-run";
import { liveGitHub, type GitHubUser, type LiveGitHub } from "./live-github";
import { check, until, type Steps, type Wait } from "./steps";

const MINUTE = 60_000;
/* Why: A real VM takes minutes to start. A proof has its own, shorter limit. */
const STEP_WITHIN_MS = 10 * MINUTE;
/* Why: A case needs 4 to 12. When each edit of Paws started the next pass, it needed over 100. */
const MAX_READS = 40;
/* Why: The person whose GitHub account the stand-in signs in as, a bot that the repository's settings
 * name, and someone that Paws doesn't know.
 */
const MEMBER: GitHubUser = { id: 1, login: "first-admin", type: "User" };
const BOT: GitHubUser = { id: 31, login: "acme-review[bot]", type: "Bot" };
const STRANGER: GitHubUser = { id: 32, login: "mallory", type: "User" };

const line = (text: string) => `Please add the line "${text}".`;

type World = { github: LiveGitHub; file: string; wait: Wait };
type Comment = { by: GitHubUser; text: string };
type PullRequestCase = {
  title: string;
  agent: "finished" | "stuck";
  /* Why: Someone else changes the same file on main just before Paws opens the pull request. */
  conflicts?: true;
  /* Why: The check fails until the file has this line. */
  ciWants?: string;
  /* Invariant: The next comments follow once the lines of those before are in the pull request. */
  comments?: readonly (readonly Comment[])[];
  ends: { merged: readonly string[] } | { asks: RegExp };
};

/* Why: What can go wrong around a pull request, each with the end where the agent puts it right and
 * the end where it can't. The expected ends are those of docs/configuration.md and docs/closeout-policy.md.
 */
export const PULL_REQUEST_CASES = {
  conflict: {
    title: "A draft that conflicts with main goes back to the agent and merges after its rebase",
    agent: "finished",
    conflicts: true,
    ends: { merged: ["someone was here", "update_plan answered"] },
  },
  "conflict-stuck": {
    title: "A conflict that the agent can't resolve becomes a question",
    agent: "stuck",
    conflicts: true,
    ends: { asks: /conflict/i },
  },
  comments: {
    title: "Comments of a member and of a named bot reach the agent, a stranger's doesn't",
    agent: "finished",
    comments: [
      [
        { by: STRANGER, text: line("from a stranger") },
        { by: MEMBER, text: line("from a member") },
        { by: BOT, text: line("from a bot") },
      ],
    ],
    ends: { merged: ["update_plan answered", "from a member", "from a bot"] },
  },
  "comments-stuck": {
    title: "Comments after the last fix round become a question",
    agent: "finished",
    comments: [
      [{ by: MEMBER, text: line("one") }],
      [{ by: MEMBER, text: line("two") }],
      [{ by: MEMBER, text: line("three") }],
    ],
    ends: { asks: /commented on pull request #1, and all 2 fix rounds are spent/ },
  },
  "failed-check": {
    title: "A failed check reaches the agent, and the work merges after the fix",
    agent: "finished",
    ciWants: "fixed the failed check",
    ends: { merged: ["update_plan answered", "fixed the failed check"] },
  },
  "failed-check-stuck": {
    title: "A check that stays red becomes a question",
    agent: "stuck",
    ciWants: "fixed the failed check",
    ends: { asks: /^CI failed on the pull request .+ used all 2 fix rounds/ },
  },
} satisfies Record<string, PullRequestCase>;
export type PullRequestCaseName = keyof typeof PULL_REQUEST_CASES;

/* Why: The test repository, with waits that a test run has time for and two fix rounds. */
export function pullRequestRepository(files: Record<string, string>): Record<string, string> {
  const closeout = ".agents/closeout.yaml";
  return {
    ...files,
    ".agents/paws.yaml": `${files[".agents/paws.yaml"]}merge:
  ready_for_review: { mode: green_and_quiet, quiet_minutes: 1 }
  review_apps: [acme-review]
  comment_quiet_seconds: 2
  comment_max_wait_seconds: 10
limits:
  ci_fix_attempts: 2
`,
    [closeout]: files[closeout]!.replace(
      "  scope: task\n",
      "  scope: task\n  fix_rounds_per_item: 2\n",
    ),
  };
}

export const runFile = (runId: string) => `runs/${runId}.txt`;
const LOG =
  "check\nThe file of this run isn't right yet.\nError: Process completed with exit code 1.\n";

export const WEBHOOK_SECRET = "fixture-webhook";

/* Why: The stand-in for GitHub, with what goes wrong in a case. Without one its checks pass. */
export function caseGitHub(
  code: Parameters<typeof liveGitHub>[0],
  name: PullRequestCaseName | null,
  runId: string,
): LiveGitHub {
  const { conflicts, ciWants }: Partial<PullRequestCase> = name ? PULL_REQUEST_CASES[name] : {};
  let moved = false;
  const live: LiveGitHub = liveGitHub(code, {
    secret: WEBHOOK_SECRET,
    people: [MEMBER.login, BOT.login],
    async ci(commit: string) {
      if (!ciWants) return null;
      const shown = Bun.spawnSync([
        "git",
        "-C",
        code.origin,
        "show",
        `${commit}:${runFile(runId)}`,
      ]);
      return shown.stdout.toString().split("\n").includes(ciWants) ? null : LOG;
    },
    async beforeOpen() {
      if (!conflicts || moved) return;
      moved = true;
      await live.moveMain(runFile(runId), "someone was here\n");
    },
  });
  return live;
}

type Run = {
  name: PullRequestCaseName;
  runId: string;
  store: Db;
  live: LiveGitHub;
  linear: { start(issue: { title: string; description: string }): Promise<string> };
  github: PublicRepository;
  steps: Steps;
  wait: Wait;
};

/* Why: One issue whose pull request runs into something, from its start to its end. Returns the work
 * that Paws merged, or null when the case ends with a question.
 */
export async function pullRequestRun(run: Run): Promise<string | null> {
  const { name, runId, store, live, linear, github, steps, wait } = run;
  const { step } = steps;
  const { title, agent, comments = [], ends }: PullRequestCase = PULL_REQUEST_CASES[name];
  const file = runFile(runId);
  const world: World = { github: live, file, wait };
  const issueId = await step("Paws is asked to do the test issue", () =>
    linear.start({ title, description: `case: ${agent} ${runId}` }),
  );
  const id = await step("Paws took the issue", () =>
    until("Paws' start on the issue", () => itemOfIssue(store, issueId), {
      ...{ withinMs: MINUTE, wait },
    }),
  );
  const records = () => pawsRecords(store, id);
  await step("Paws opened a draft", () =>
    until("The draft pull request", async () => live.code.github.opened.length === 1, {
      ...{ withinMs: STEP_WITHIN_MS, wait },
    }),
  );
  for (const [at, round] of comments.entries())
    await step(`The agent got the comments, part ${at + 1}`, () =>
      commentRound(world, round, "asks" in ends && at === comments.length - 1),
    );
  const last = await step("asks" in ends ? "Paws asks a person" : "Paws merged the work", () =>
    until(
      "The end of the work",
      async () => {
        const now = await records();
        if ("asks" in ends) {
          check(now.item?.state !== "merged", "Paws merged the work without asking.");
          return now.questions.length > 0 && now;
        }
        check(now.questions.length === 0, `Paws asks: ${now.questions[0]}`);
        return TERMINAL_WORK_ITEM_STATES.some((state) => state === now.item?.state) && now;
      },
      { withinMs: STEP_WITHIN_MS, wait },
    ),
  );
  if ("asks" in ends)
    await step("The question says what happened, and the pull request stays open", async () => {
      check(ends.asks.test(last.questions[0]!), `Paws asks: ${last.questions[0]}`);
      check(last.questions.length === 1, `Paws asks ${last.questions.length} questions.`);
      check((await live.pull(1))["state"] === "open", "The pull request isn't open.");
    });
  else
    await step("GitHub merged one pull request with every change", async () => {
      check(last.item?.state === "merged", `The work ended as ${last.item?.state}.`);
      const pulls = await github.pullsOf(last.item.branchName!);
      check(pulls.length === 1, `GitHub has ${pulls.length} pull requests for the work.`);
      check(pulls[0]!.merged_at !== null, "The pull request isn't merged.");
      const lines = (await github.file(file)).split("\n").filter(Boolean);
      check(
        lines.toSorted().join() === ends.merged.toSorted().join(),
        `${file} on main says: ${lines.join(", ")}`,
      );
    });
  await step("Paws edited the pull request only to change it", async () =>
    check(live.edits.needless.length === 0, `Needless edits: ${live.edits.needless.join("; ")}`),
  );
  await step("Paws looked at the pull request only a few times", async () =>
    check(live.reads() <= MAX_READS, `Paws read the pull request ${live.reads()} times.`),
  );
  await step("Paws took every event of GitHub", async () => {
    const kinds = new Set(live.events);
    check(live.refused.length === 0, live.refused.join("; "));
    for (const kind of ["pull_request.opened", "issue_comment.created"])
      check(kinds.has(kind), `GitHub sent no ${kind}, only ${[...kinds].join(", ")}.`);
  });
  return "asks" in ends ? null : id;
}

async function commentRound(
  { github, file, wait }: World,
  round: readonly Comment[],
  last: boolean,
) {
  for (const { by, text } of round) github.comment(1, by, text);
  if (last) return;
  const wanted = round
    .filter(({ by }) => by !== STRANGER)
    .map(({ text }) => /"(.+)"/.exec(text)![1]!);
  await until(
    "The agent's answer to the comments",
    async () => {
      const { head } = await github.pull(1);
      const { stdout } = Bun.spawnSync([
        "git",
        "-C",
        github.code.origin,
        "show",
        `${head.sha}:${file}`,
      ]);
      const lines = stdout.toString().split("\n");
      return wanted.every((one) => lines.includes(one));
    },
    { withinMs: STEP_WITHIN_MS, wait },
  );
}
