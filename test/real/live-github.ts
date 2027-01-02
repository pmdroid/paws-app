import { createHmac, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { GitHubClient } from "../../packages/plugin-github/src/github";
import type { ProofContext } from "../proofs/harness";

type GitHubRequest = Parameters<GitHubClient["request"]>[0];
type Answer = Awaited<ReturnType<GitHubClient["request"]>>;
type Fields = Record<string, unknown>;
export type GitHubUser = { id: number; login: string; type: "User" | "Bot" };
/* Why: The log of a failed check, or null when the check passes. */
export type Ci = (commit: string) => Promise<string | null>;

const REPOSITORY = "acme/widgets";
/* Why: The App of test/proofs/fixtures/github-over-fetch.ts, which Paws acts as. */
const APP = { id: 4609, slug: "paws-fixture" };
const PAWS: GitHubUser = { id: 2, login: `${APP.slug}[bot]`, type: "Bot" };
const INSTALLATION = { id: 77 };
const repository = {
  ...{ id: 9, name: "widgets", full_name: REPOSITORY, default_branch: "main" },
  owner: { login: "acme" },
};
const CHECK_MS = 3_000;
const TAKEN_MS = 5_000;

async function git(origin: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-C", origin, ...args], { stdout: "pipe", stderr: "pipe" });
  const [code, out, problem] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out: out.trim(), problem };
}

async function must(origin: string, ...args: string[]) {
  const { code, out, problem } = await git(origin, ...args);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${problem}`);
  return out;
}

/* Why: What GitHub does by itself around a pull request, on top of the harness's fake GitHub: it keeps
 * drafts, sees conflicts, runs the checks of a push unless the pull request conflicts with main, and
 * reports everything that happens, Paws' own edits included, in signed webhooks.
 */
export function liveGitHub(
  code: Pick<ProofContext, "github" | "origin">,
  options: {
    secret: string;
    /* Why: Who may write to the repository. */
    people: readonly string[];
    ci?: Ci;
    /* Why: What someone else does just before Paws opens the pull request. */
    beforeOpen?: () => Promise<void>;
  },
) {
  const { origin, github } = code;
  const ci = options.ci ?? (async () => null);
  const drafts = new Map<number, boolean>();
  const openedAt = new Map<number, number>();
  const pushedAt = new Map<string, number>();
  const checks = new Map<string, { id: number; startedAt: number; log?: string | null }>();
  const seen = { refs: null as Map<string, string> | null, merges: new Map<string, boolean>() };
  const events: string[] = [];
  const refused: string[] = [];
  const edits = { needed: 0, needless: [] as string[] };
  let reads = 0;
  let port: number | null = null;
  let sending = Promise.resolve();
  let looking = Promise.resolve();

  function send(event: string, sender: GitHubUser, payload: Fields) {
    const to = port;
    if (to === null) return;
    const body = JSON.stringify({ ...payload, repository, sender, installation: INSTALLATION });
    const name = [event, payload.action].filter(Boolean).join(".");
    events.push(name);
    const signature = createHmac("sha256", options.secret).update(body).digest("hex");
    sending = sending.then(async () => {
      const answer = await fetch(`http://127.0.0.1:${to}/webhooks/github`, {
        method: "POST",
        keepalive: false,
        signal: AbortSignal.timeout(TAKEN_MS),
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-github-delivery": randomUUID(),
          "x-hub-signature-256": `sha256=${signature}`,
        },
        body,
      }).catch((error: Error) => error);
      if (answer instanceof Error) refused.push(`${name}: ${answer.message}`);
      else if (!answer.ok) refused.push(`${name}: ${answer.status} ${await answer.text()}`);
    });
  }

  async function merges(head: string) {
    const main = await must(origin, "rev-parse", "main");
    const key = `${main} ${head}`;
    const known = seen.merges.get(key);
    if (known !== undefined) return known;
    const { code: conflicts } = await git(origin, "merge-tree", "--write-tree", main, head);
    seen.merges.set(key, conflicts === 0);
    return conflicts === 0;
  }

  async function shown(pull: Fields): Promise<Fields> {
    const number = pull["number"] as number;
    const draft = drafts.get(number) ?? false;
    const head = { ...(pull["head"] as { ref: string; sha: string }) };
    const clean = pull["state"] !== "open" || (await merges(head.sha));
    return {
      ...pull,
      ...{ draft, node_id: `PR_${number}`, user: PAWS },
      created_at: new Date(openedAt.get(number) ?? 0).toISOString(),
      mergeable: clean,
      mergeable_state: clean ? (draft ? "draft" : "clean") : "dirty",
      head: { ...head, repo: { id: repository.id, full_name: REPOSITORY } },
    };
  }

  async function pullOf(number: number) {
    const path = `/repos/${REPOSITORY}/pulls/${number}`;
    const { body } = await github.client.request({ method: "GET", path, token: "ghs_look" });
    return (await shown(body as Fields)) as Fields & { head: { ref: string; sha: string } };
  }

  const report = async (action: string, number: number, sender: GitHubUser, more: Fields = {}) =>
    send("pull_request", sender, { action, number, pull_request: await pullOf(number), ...more });

  /* Invariant: Like GitHub, a push to a pull request that conflicts with main starts no check. */
  async function pushed(number: number) {
    const { head } = await pullOf(number);
    if (!(await merges(head.sha)) || checks.has(head.sha)) return;
    checks.set(head.sha, { id: 500 + checks.size, startedAt: Date.now() });
  }

  const openOn = (branch: string) =>
    github.opened.findIndex(({ head }, at) => head === branch && !github.closed.has(at + 1)) + 1;

  async function lookOnce() {
    const listed = await must(
      ...[origin, "for-each-ref", "--format=%(refname:short) %(objectname)"],
      "refs/heads",
    );
    const refs = new Map(listed.split("\n").map((line) => line.split(" ") as [string, string]));
    const before = seen.refs ?? refs;
    seen.refs = refs;
    for (const [branch, after] of refs) {
      if (before.get(branch) === after) continue;
      pushedAt.set(after, Date.now());
      send("push", PAWS, { ref: `refs/heads/${branch}`, after, deleted: false });
      const number = openOn(branch);
      if (!number || !before.has(branch)) continue;
      await pushed(number);
      await report("synchronize", number, PAWS);
    }
    for (const branch of before.keys())
      if (!refs.has(branch))
        send("push", PAWS, { ref: `refs/heads/${branch}`, after: "0".repeat(40), deleted: true });
    for (const [commit, run] of checks) {
      if (run.log !== undefined || Date.now() - run.startedAt < CHECK_MS) continue;
      run.log = await ci(commit);
      const suite = {
        ...{ id: run.id, head_sha: commit, status: "completed", app: { slug: "github-actions" } },
        head_branch: [...refs].find(([, tip]) => tip === commit)?.[0] ?? null,
        conclusion: conclusion(run),
      };
      send("check_suite", PAWS, { action: "completed", check_suite: suite });
    }
  }
  /* Invariant: One look at a time, so that each change is reported once. */
  const look = () => {
    const next = looking.then(lookOnce);
    looking = next.catch(() => {});
    return next;
  };

  const status = (run: { log?: string | null }) =>
    run.log === undefined ? "in_progress" : "completed";
  const conclusion = (run: { log?: string | null }) =>
    run.log === undefined ? null : run.log === null ? "success" : "failure";
  const urlOf = (run: { id: number }) => `https://github.com/${REPOSITORY}/actions/runs/${run.id}`;

  function rollup(commit: string) {
    const run = checks.get(commit);
    if (!run) return null;
    const url = urlOf(run);
    const state = conclusion(run)?.toUpperCase() ?? null;
    const node = {
      ...{ name: "check", status: status(run).toUpperCase(), conclusion: state },
      ...{ detailsUrl: `${url}/job/${run.id * 10}`, databaseId: run.id * 10, summary: null },
      startedAt: new Date(run.startedAt).toISOString(),
      completedAt: state && new Date(run.startedAt + CHECK_MS).toISOString(),
      checkSuite: {
        app: { slug: "github-actions" },
        workflowRun: { event: "pull_request", url, file: { path: ".github/workflows/check.yml" } },
      },
    };
    const pageInfo = { hasNextPage: false, endCursor: null };
    return { state: state ?? "PENDING", contexts: { nodes: [node], pageInfo } };
  }

  async function graphql(request: GitHubRequest): Promise<Answer> {
    const { query, variables } = request.body as { query: string; variables: Fields };
    if (query.startsWith("query CommitChecks")) {
      const oid = String(variables["commit"]);
      const object = { oid, statusCheckRollup: rollup(oid) };
      return { status: 200, body: { data: { repository: { object } } } };
    }
    if (query.startsWith("mutation MarkReady")) {
      const number = Number(String(variables["id"]).slice("PR_".length));
      drafts.set(number, false);
      await report("ready_for_review", number, PAWS);
      const pullRequest = { isDraft: false };
      return { status: 200, body: { data: { markPullRequestReadyForReview: { pullRequest } } } };
    }
    if (
      query.startsWith("mutation UpdatePullRequestBranch") &&
      !(await merges(String(variables["expectedHead"])))
    )
      return {
        status: 200,
        body: { data: null, errors: [{ message: "merge conflict between base and head" }] },
      };
    if (query.startsWith("query MergeQueueEntry")) {
      const { node_id: id, head, state } = await pullOf(Number(variables["number"]));
      const pullRequest = {
        ...{ id, state: String(state).toUpperCase(), headRefOid: head.sha, baseRefName: "main" },
        ...{ mergeCommit: null, mergeQueueEntry: null },
      };
      return { status: 200, body: { data: { repository: { pullRequest } } } };
    }
    const answer = await github.client.request(request);
    if (!query.startsWith("query MergeReadiness")) return answer;
    reads++;
    const body = answer.body as {
      data: { repository: { object: Fields; pullRequest: Fields } };
    };
    const { object, pullRequest } = body.data.repository;
    const number = Number(variables["number"]);
    object["statusCheckRollup"] = rollup(String(variables["head"]));
    pullRequest["isDraft"] = drafts.get(number) ?? false;
    pullRequest["createdAt"] = new Date(openedAt.get(number) ?? 0).toISOString();
    return answer;
  }

  function actions({ path }: GitHubRequest): Answer | null {
    const ok = (body: unknown): Answer => ({ status: 200, body });
    const [, commit, kind] = /\/commits\/([a-f0-9]{40})\/check-(runs|suites)/.exec(path) ?? [];
    if (commit) {
      const run = checks.get(commit);
      const app = { slug: "github-actions" };
      if (kind === "runs") {
        const check_runs = run ? [{ name: "check", app, status: status(run) }] : [];
        return ok({ total_count: check_runs.length, check_runs });
      }
      const at = pushedAt.get(commit);
      return ok({ check_suites: at ? [{ created_at: new Date(at).toISOString() }] : [] });
    }
    const wanted = /\/actions\/runs\?head_sha=([a-f0-9]{40})/.exec(path)?.[1];
    if (wanted) {
      const run = checks.get(wanted);
      const at = run && new Date(run.startedAt).toISOString();
      const workflow_runs = run
        ? [
            {
              ...{ id: run.id, run_attempt: 1, path: ".github/workflows/check.yml" },
              ...{ event: "pull_request", head_branch: null, head_sha: wanted },
              ...{ status: status(run), conclusion: conclusion(run), html_url: urlOf(run) },
              ...{ run_started_at: at, updated_at: at },
              head_repository: { full_name: REPOSITORY },
            },
          ]
        : [];
      return ok({ total_count: workflow_runs.length, workflow_runs });
    }
    const [, id, part] =
      /\/actions\/(?:runs|jobs)\/(\d+)\/(?:attempts\/1\/)?(jobs|logs)/.exec(path) ?? [];
    const run = [...checks.values()].find(
      (one) => one.id === Number(id) || one.id * 10 === Number(id),
    );
    if (!run) return null;
    if (part === "logs") return ok(run.log ?? "");
    const job = {
      ...{ id: run.id * 10, run_attempt: 1, name: "check", steps: [] },
      ...{ status: status(run), conclusion: conclusion(run) },
    };
    return ok({ total_count: 1, jobs: [job] });
  }

  type Comment = Fields & { id: number; body: string };
  function commented(action: string, number: number, comment: Comment, by: GitHubUser) {
    const issue = {
      number,
      pull_request: { url: `https://github.com/${REPOSITORY}/pull/${number}` },
    };
    send("issue_comment", by, { action, issue, comment });
  }

  async function respond(request: GitHubRequest): Promise<Answer> {
    const { method, path } = request;
    if (path === "/graphql") return graphql(request);
    const own = method === "GET" && actions(request);
    if (own) return own;
    const person = /\/collaborators\/([^/]+)\/permission$/.exec(path)?.[1];
    if (person && !options.people.includes(decodeURIComponent(person)))
      return { status: 404, body: { message: "Not Found" } };
    const opens = method === "POST" && path.endsWith("/pulls");
    if (opens) {
      await options.beforeOpen?.();
      await look();
    }
    const number = Number(/\/(?:pulls|issues)\/(\d+)/.exec(path)?.[1]);
    const edit = method === "PATCH" && /\/pulls\/\d+$/.test(path);
    if (edit) {
      const wanted = request.body as Fields;
      const now: Fields = { ...github.opened[number - 1]! };
      const changes = Object.keys(wanted).filter((key) => wanted[key] !== (now[key] ?? "open"));
      if (changes.length > 0) edits.needed++;
      else edits.needless.push(`#${number}: ${Object.keys(wanted).join(", ")}`);
    }
    const comment = /\/issues\/comments\/(\d+)$/.exec(path)?.[1];
    const answer = await github.client.request(request);
    if (answer.status >= 300) return answer;
    if (opens) {
      const pull = answer.body as { number: number };
      drafts.set(pull.number, (request.body as { draft?: boolean }).draft === true);
      openedAt.set(pull.number, Date.now());
      await pushed(pull.number);
      await report("opened", pull.number, PAWS);
      return { ...answer, body: await pullOf(pull.number) };
    }
    if (edit) {
      const closes = (request.body as { state?: string }).state === "closed";
      await report(closes ? "closed" : "edited", number, PAWS, { changes: {} });
    } else if (method === "PUT" && path.endsWith("/merge")) {
      await report("closed", number, PAWS);
      await look();
    } else if (method === "POST" && path.endsWith("/labels")) await report("labeled", number, PAWS);
    else if (method === "POST" && path.endsWith("/comments")) {
      const posted = answer.body as Comment;
      // Why: The harness keeps this same object and shows it in the list of comments.
      Object.assign(posted, {
        created_at: new Date().toISOString(),
        ...{ user: PAWS, performed_via_github_app: APP },
      });
      commented("created", number, posted, PAWS);
    } else if (method === "PATCH" && comment) {
      const [at] = [...github.comments].find(([, list]) =>
        list.some(({ id }) => id === Number(comment)),
      )!;
      commented("edited", at, answer.body as Comment, PAWS);
    } else if (method === "GET" && /\/pulls\/\d+$/.test(path))
      return { ...answer, body: await shown(answer.body as Fields) };
    else if (method === "GET" && /\/pulls\?/.test(path))
      return { ...answer, body: await Promise.all((answer.body as Fields[]).map(shown)) };
    return answer;
  }

  const client: GitHubClient = { request: respond };
  return {
    code: { origin, github: { ...github, client } },
    events,
    refused,
    edits,
    /* Why: Each pass of the merge step reads the pull request and its checks once or twice. */
    reads: () => reads,
    look,
    pull: pullOf,
    checksOf: (commit: string) => checks.get(commit),
    listen(to: number) {
      port = to;
    },
    async stop() {
      port = null;
      await looking;
      await sending;
    },
    comment(number: number, user: GitHubUser, body: string) {
      const id = 9_000 + [...github.comments.values()].flat().length;
      const comment = {
        ...{ id, body, user, created_at: new Date().toISOString() },
        html_url: `https://github.com/${REPOSITORY}/pull/${number}#issuecomment-${id}`,
        performed_via_github_app: null,
      };
      github.comments.set(number, [...(github.comments.get(number) ?? []), comment]);
      commented("created", number, comment, user);
    },
    /* Why: Someone else's work reaches main. */
    async moveMain(path: string, text: string) {
      const clone = join(origin, "..", `someone-${randomUUID()}`);
      await must(origin, "clone", "-q", origin, clone);
      try {
        await Bun.write(join(clone, path), text);
        await must(clone, "add", path);
        const who = ["-c", "user.name=Someone", "-c", "user.email=someone@example.test"];
        await must(clone, ...who, "commit", "-q", "-m", `Change ${path}`);
        await must(clone, "push", "-q", "origin", "HEAD:refs/heads/main");
      } finally {
        rmSync(clone, { recursive: true });
      }
    },
  };
}

export type LiveGitHub = ReturnType<typeof liveGitHub>;
