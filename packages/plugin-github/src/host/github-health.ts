import { z } from "zod";
import {
  GITHUB_APP_EVENTS,
  mintInstallationToken,
  signAppJwt,
  splitRepository,
  type GitHubClient,
} from "../github";
import { journalCaught } from "../runtime";
import type { HostCall, IssueProviderHealthRow } from "../../../../src/plugins/api";
import type { GitHubAccount } from "./github-api";

const RATE_HEADROOM = 100;

const FIX = {
  "github-app-installation":
    "Install the GitHub App on the repository and connect it on the GitHub page in Workspace › Plugins (docs/github-app.md).",
  "github-app-push":
    "Give the GitHub App Contents, Pull requests and Issues write permission and accept the new permissions on the installation (docs/github-app.md).",
  "github-rate": "Wait for the GitHub rate limit to recover.",
  "github-app-events":
    "In the GitHub App settings, under Permissions & events, subscribe to Check run, Check suite, Status, Pull request, Pull request review, Pull request review comment, Issue comment, Merge group, Push and Release, then accept the change on the installation (docs/github-app.md).",
  "github-issues":
    "Give the GitHub App Issues read and write permission and the Issues event (docs/github-app.md).",
} as const;

type Row = keyof typeof FIX;

const LABEL: Record<Row, string> = {
  "github-app-installation": "GitHub App installation",
  "github-app-push": "GitHub App push",
  "github-rate": "GitHub rate",
  "github-app-events": "GitHub App events",
  "github-issues": "GitHub issues",
};

type Fact = { ok: boolean; detail: string };

const eventsSchema = z.object({ events: z.array(z.string()) });
const rateSchema = z.object({ resources: z.object({ core: z.object({ remaining: z.number() }) }) });
const installationSchema = z.object({
  id: z.number(),
  suspended_at: z.string().nullish(),
  permissions: z.record(z.string(), z.unknown()).optional(),
  events: z.array(z.string()).optional(),
});

/* Invariant: Reads GitHub and changes nothing there. A check that wasn't reached reads as failed. */
export async function gitHubHealth(
  account: GitHubAccount,
  github: GitHubClient,
  { repository, now }: { repository: string | undefined; now: Date },
  call?: HostCall,
): Promise<readonly IssueProviderHealthRow[]> {
  const facts: Record<Exclude<Row, "github-issues">, Fact> & { "github-issues"?: Fact } = {
    "github-app-installation": { ok: false, detail: "no repository is chosen" },
    "github-app-push": { ok: false, detail: "GitHub App installation was not checked" },
    "github-rate": { ok: false, detail: "rate limit was not read" },
    "github-app-events": { ok: false, detail: "GitHub App events were not read" },
  };
  const client: GitHubClient = call?.signal
    ? { request: (input) => github.request({ signal: call.signal, ...input }) }
    : github;

  async function read(name: string) {
    const app = await account.app();
    const { owner, repo } = splitRepository(name);
    const token = signAppJwt(app.appId, app.privateKeyPem, now);
    const own = await client.request({ method: "GET", path: "/app", token });
    facts["github-app-events"] = eventsFact(own.status, own.body);
    const answer = await client.request({
      method: "GET",
      path: `/repos/${owner}/${repo}/installation`,
      token,
    });
    const installed = installationSchema.safeParse(answer.body);
    const installation = (ok: boolean, detail: string) => {
      facts["github-app-installation"] = { ok, detail };
    };
    if (answer.status !== 200 || !installed.success)
      return installation(false, `the GitHub App is not installed on ${name}`);
    const { id, suspended_at, permissions, events } = installed.data;
    const missing = [
      ...(permissions?.["issues"] === "write" ? [] : ["Issues read and write access"]),
      ...(events?.includes("issues") ? [] : ["Issues events"]),
    ];
    facts["github-issues"] = {
      ok: missing.length === 0,
      detail: missing.length
        ? `GitHub Issues intake needs ${missing.join(" and ")}`
        : "Issues write access and events available",
    };
    if (suspended_at) return installation(false, `installation ${id} is suspended`);
    if (app.installationId !== String(id))
      return installation(
        false,
        `Paws uses installation ${app.installationId}, but ${name} has installation ${id}`,
      );
    installation(true, `installation ${id} on ${name}`);
    facts["github-app-push"] = { ok: false, detail: `no push access to ${name}` };
    const minted = await mintInstallationToken({
      ...app,
      client,
      owner,
      repo,
      access: "write",
      now,
    });
    facts["github-app-push"] = { ok: true, detail: `push access to ${name}` };
    const rate = await client.request({ method: "GET", path: "/rate_limit", token: minted.token });
    const left = rateSchema.safeParse(rate.body).data?.resources.core.remaining;
    if (rate.status === 200 && left !== undefined)
      facts["github-rate"] = { ok: left >= RATE_HEADROOM, detail: `${left} remaining` };
  }

  if (repository !== undefined)
    await read(repository).catch((error: unknown) => {
      journalCaught(error, "code-host.github.health", null);
      const message = error instanceof Error ? error.message : "GitHub could not be reached";
      const push = facts["github-app-push"];
      if (!facts["github-app-installation"].ok)
        facts["github-app-installation"] = { ok: false, detail: message };
      else if (!push.ok)
        facts["github-app-push"] = { ok: false, detail: `${push.detail}: ${message}` };
    });

  return Object.entries(facts).map(([id, { ok, detail }]) => ({
    id,
    label: LABEL[id as Row],
    // Why: Work goes on without GitHub Issues, so its fix is only advice.
    ok: ok || id === "github-issues",
    detail,
    ...(ok ? {} : { fix: FIX[id as Row] }),
  }));
}

function eventsFact(status: number, body: unknown): Fact {
  const read = eventsSchema.safeParse(body);
  if (status !== 200 || !read.success)
    return { ok: false, detail: "GitHub App events could not be read" };
  const missing = GITHUB_APP_EVENTS.filter((event) => !read.data.events.includes(event));
  return missing.length === 0
    ? { ok: true, detail: `subscribed to ${GITHUB_APP_EVENTS.length} events Paws uses` }
    : { ok: false, detail: `not subscribed to ${missing.join(", ")}` };
}
