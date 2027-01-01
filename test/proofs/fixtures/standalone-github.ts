import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { JOB_KIND } from "../../../src/core";
import { standaloneTeamId, type Db, type Q } from "../../../src/db";
import { startPaws } from "../../../src/index";
import { ISSUE_VM_SWEEP_JOB } from "../../../src/issue-vm";
import { WORKSPACE_COOKIE } from "../../../src/workspace";

export const PUBLIC = "https://paws.example";

const pending = ({ t }: Q, queue: string) =>
  and(eq(t.job.queue, queue), eq(t.job.status, "pending"));

// Why: The scheduler looks every 30 seconds. A proof has it look now instead of waiting.
export async function lookNow(store: Db) {
  for (const queue of [JOB_KIND.schedulerTick, ISSUE_VM_SWEEP_JOB, "runner.models.refresh"])
    await store.run((q) =>
      q.exec(q.orm.update(q.t.job).set({ runAt: Date.now() }).where(pending(q, queue))),
    );
}

/* Why: A Paws whose users sign in with GitHub, and what its dashboard asks it. */
export async function openWithGitHub(env: Record<string, string>) {
  const paws = await startPaws(env);
  let cookie = "";
  let csrf = "";
  const ask = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${paws.server.port}${path}`, {
      redirect: "manual",
      // Why: Waiting for work can outlast an idle socket. Start each request on a fresh connection.
      keepalive: false,
      ...init,
      headers: {
        ...{ host: new URL(PUBLIC).host, origin: PUBLIC, "x-paws-csrf": csrf, cookie },
        ...(init.headers as Record<string, string>),
      },
    });
  const session = async () => {
    const found = (await (await ask("/api/auth/session")).json()) as Record<string, string>;
    csrf = found["csrfToken"] ?? "";
    return { workspaceId: found["workspaceId"]!, userId: found["userId"]! };
  };
  return {
    ...paws,
    ask,
    session,
    async signIn(path: string, fields?: Record<string, string>) {
      const begun = fields
        ? await ask("/setup", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              ...fields,
              token: new URL(path, PUBLIC).searchParams.get("token")!,
            }).toString(),
          })
        : await ask(path);
      const state = new URL(begun.headers.get("location")!).searchParams.get("state");
      cookie = begun.headers.get("set-cookie")!.split(";")[0]!;
      const done = await ask(`/auth/github/callback?state=${state}&code=fixture`);
      cookie = done.headers
        .getSetCookie()
        .find((value) => value.startsWith(`${WORKSPACE_COOKIE}=`))!
        .split(";")[0]!;
      return await session();
    },
    async send(path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
      const answer = await ask(path, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await answer.text();
      assert(answer.ok, `${method} ${path}: ${answer.status} ${text}`);
      return JSON.parse(text);
    },
    look: () => lookNow(paws.store),
  };
}
export type OpenedWithGitHub = Awaited<ReturnType<typeof openWithGitHub>>;

export async function connectGitHub(
  { ask, send }: Pick<OpenedWithGitHub, "ask" | "send">,
  workspaceId: string,
) {
  const setup = "/api/workspaces/repository-setup";
  const { authorizationUrl } = await send(setup, {});
  const state = new URL(authorizationUrl).searchParams.get("state");
  const back = await ask(`/auth/github-app/callback?state=${state}&code=fixture`);
  assert.equal(back.status, 303, await back.text());
  const { setupId, installationId, repositories } = await send(setup);
  const mappings = repositories.map(({ repository }: { repository: string }) => ({
    ...{ repository, teamId: standaloneTeamId(workspaceId) },
  }));
  await send(setup, { setupId, installationId, mappings }, "PUT");
}
