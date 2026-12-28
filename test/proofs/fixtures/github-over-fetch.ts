import assert from "node:assert/strict";
import { spyOn } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as acp from "../../../src/acp";
import * as git from "../../../src/git";
import { serveGitHost } from "../../local/paws-git";
import type { ProofContext } from "../harness";

const API = "https://api.github.com";
const REPOSITORY = "acme/widgets";
const REMOTE = `https://github.com/${REPOSITORY}.git`;
const APP = { id: 4609, client_id: "Iv1.fixture", slug: "paws-fixture" };
const BOT = `${APP.slug}[bot]`;
const ADMIN = { id: 1, login: "first-admin", name: "First Admin", type: "User" };
// Why: Paws refuses a commit that doesn't name who the work is for.
export const ADMIN_TRAILER = `Co-authored-by: ${ADMIN.name} <${ADMIN.id}+${ADMIN.login}@users.noreply.github.com>`;
const INSTALLATION = {
  id: 77,
  app_id: APP.id,
  suspended_at: null,
  account: { login: "acme", type: "Organization" },
  permissions: { contents: "write", pull_requests: "write", checks: "write", issues: "write" },
};

/* Why: The harness's fake GitHub, answered to the fetch calls of Paws's GitHub client. Paws then
 * signs in, connects its App and publishes with the code it uses in production.
 */
export function gitHubOverFetch(proof: Pick<ProofContext, "github" | "origin">, root: string) {
  const host = serveGitHost(dirname(proof.origin), root);
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const privateKeyPem = key.export({ type: "pkcs1", format: "pem" }).toString();
  const repository = {
    ...{ id: 9, name: "widgets", full_name: REPOSITORY, private: false, default_branch: "main" },
    ...{ archived: false, disabled: false, owner: { login: "acme", type: "Organization" } },
    permissions: { admin: true, push: true, pull: true },
  };
  const repositories = { total_count: 1, repositories: [repository] };
  const token = (body: { permissions: Record<string, string> }) => ({
    token: "ghs_fixture",
    expires_at: new Date(Date.now() + 3_000_000).toISOString(),
    repository_selection: "selected",
    repositories: [repository],
    permissions: body.permissions,
  });
  const app: Record<string, (body: never) => unknown> = {
    "GET /app": () => APP,
    "GET /user": () => ADMIN,
    [`GET /users/${encodeURIComponent(BOT)}`]: () => ({ id: 2, login: BOT, type: "Bot" }),
    "GET /user/installations": () => ({ total_count: 1, installations: [INSTALLATION] }),
    [`GET /user/installations/${INSTALLATION.id}/repositories`]: () => repositories,
    "GET /installation/repositories": () => repositories,
    [`GET /app/installations/${INSTALLATION.id}`]: () => INSTALLATION,
    [`GET /repos/${REPOSITORY}/installation`]: () => INSTALLATION,
    [`GET /repos/${REPOSITORY}`]: () => repository,
    [`POST /app/installations/${INSTALLATION.id}/access_tokens`]: token,
  };
  const unknown: string[] = [];
  return {
    unknown,
    stop: host.stop,
    fields: {
      appId: String(APP.id),
      clientId: APP.client_id,
      clientSecret: "fixture-secret",
      privateKeyPem,
      webhookSecret: "fixture-webhook",
    },
    async answer(url: URL, init: RequestInit = {}): Promise<Response | null> {
      if (url.href === "https://github.com/login/oauth/access_token")
        return Response.json({ access_token: "ghu_fixture", scope: "", token_type: "bearer" });
      if (url.href.startsWith(`${REMOTE}/`)) {
        const read = await host.access.gitAccess("fixture/repository", "read");
        assert(read.state === "ready");
        return await fetch(url.href.replace(REMOTE, read.value.url), init);
      }
      if (url.origin !== API) return null;
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      if (`${method} ${url.pathname}` === "DELETE /installation/token")
        return new Response(null, { status: 204 });
      const sent = new Headers(init.headers).get("authorization")?.slice("Bearer ".length) ?? "";
      const asApp =
        url.pathname.startsWith("/app") || url.pathname.endsWith("widgets/installation");
      const asUser = url.pathname.startsWith("/user/") || url.pathname === "/user";
      const either = url.pathname === `/repos/${REPOSITORY}`;
      const wanted = asApp ? "eyJ" : asUser || (either && sent === "ghu_fixture") ? "ghu_" : "ghs_";
      if (!sent.startsWith(wanted)) {
        unknown.push(`${method} ${url.pathname} with the wrong credential`);
        return Response.json({ message: "Bad credentials" }, { status: 401 });
      }
      const asked = /^\/repos\/acme\/widgets\/pulls\/(\d+)\/requested_reviewers$/.exec(
        url.pathname,
      );
      if (method === "POST" && asked)
        return Response.json({ number: Number(asked[1]) }, { status: 201 });
      const own = app[`${method} ${url.pathname}`];
      if (own) return Response.json(own(body as never), { status: method === "POST" ? 201 : 200 });
      try {
        const answer = await proof.github.client.request({
          method: method as "GET",
          path: url.pathname + url.search,
          token: sent,
          body,
        });
        if (answer.status === 204) return new Response(null, { status: 204 });
        const commits = /\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})/.exec(url.pathname);
        const found = answer.body as { merge_base_commit?: { sha: string } };
        if (commits && found.merge_base_commit) {
          const { sha } = found.merge_base_commit;
          const behind = sha === commits[2] ? "behind" : "diverged";
          const status = sha === commits[1] ? "ahead" : behind;
          const same = commits[1] === commits[2];
          return Response.json({ ...found, status: same ? "identical" : status });
        }
        return Response.json(answer.body, { status: answer.status });
      } catch (error) {
        unknown.push(error instanceof Error ? error.message : String(error));
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
    },
  };
}

/* Why: Paws gives Git the repository's address on GitHub, and Git reads the proof's own repository
 * instead. Most calls run through these two functions. The runner's own checks read the computer's Git
 * settings.
 */
export function gitForGitHub(root: string, origin: string): () => void {
  const settings = join(root, "gitconfig");
  writeFileSync(
    settings,
    `[url "${origin}"]\n\tinsteadOf = ${REMOTE}\n[protocol "https"]\n\tallow = never\n`,
  );
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = settings;
  const real = git.defaultGitExec;
  const spied = spyOn(git, "defaultGitExec").mockImplementation((bin) => {
    const run = real(bin);
    return (args, options) => {
      const relayed = options.env.GIT_ALLOW_PROTOCOL === "http";
      const env = { ...options.env, GIT_ALLOW_PROTOCOL: relayed ? "http" : "file" };
      return run(["-c", `url.${origin}.insteadOf=${REMOTE}`, ...args], { ...options, env });
    };
  });
  const runAcp = acp.git;
  const spiedAcp = spyOn(acp, "git").mockImplementation((args, options) =>
    options?.env?.GIT_ALLOW_PROTOCOL === "https"
      ? runAcp(["-c", `url.${origin}.insteadOf=${REMOTE}`, ...args], {
          ...options,
          env: { ...options.env, GIT_ALLOW_PROTOCOL: "file" },
        })
      : runAcp(args, options),
  );
  return () => {
    spied.mockRestore();
    spiedAcp.mockRestore();
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
  };
}
