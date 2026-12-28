import { journalCaught } from "../journal";
import { createHash, createHmac } from "node:crypto";
import {
  ATTRIBUTION_SETTINGS_PATH,
  beginGitHubAttributionSteps,
  consumeGitHubAttributionRequest,
  githubAttribution,
  requireAttributionSession,
  revokeGitHubAttribution,
  saveGitHubAttribution,
  type AttributionBinding,
  type Db,
} from "../db";
import { readWorkspaceJson } from "./administration";
import { type GitHubAppClient, exchangeGitHubUser, githubNoreplyEmail } from "./github-identity";
import { GITHUB_ATTRIBUTION_CALLBACK, gitHubAppMissing } from "./github-callbacks";
import { createGitHubUserGrants } from "./github-user-grant";
import {
  cookieValue,
  requestWorkspaceSession,
  validWorkspaceCsrf,
  workspaceSecret,
  workspaceTokenHash,
} from "./session";

const PATH = "/api/workspaces/github-attribution";
const CALLBACK = GITHUB_ATTRIBUTION_CALLBACK;
const AS_MEMBER = ".pr";
const NOT_CONFIGURED = "Ask a workspace admin to set up the GitHub App in Settings.";

export function createGitHubAttributionLink(options: {
  store: Db;
  origin: string;
  client: () => GitHubAppClient | undefined;
  local?: boolean;
  refresh: (workspaceId: string, userId: string) => Promise<void>;
  secretsDir?: string;
  fetch?: typeof fetch;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const http = options.fetch ?? fetch;
  const { origin, protocol } = new URL(options.origin);
  // Why: A browser keeps a `Secure` cookie only from HTTPS. Only a local Paws opens without it.
  const [cookieName, cookieAttributes] =
    !options.local || protocol === "https:"
      ? ["__Host-paws-attribution", "Path=/; Secure; HttpOnly; SameSite=Lax"]
      : ["paws-attribution", "Path=/; HttpOnly; SameSite=Lax"];
  const notConfigured = options.local ? gitHubAppMissing(true) : NOT_CONFIGURED;
  const { secretsDir } = options;
  // Security: Keep each member's grant operations serialized across App secret rotations.
  const grants =
    secretsDir === undefined
      ? undefined
      : createGitHubUserGrants({ ...options, secretsDir, fetch: http, now });
  async function begin(
    client: { clientId: string; clientSecret: string },
    binding: AttributionBinding,
    pullRequestsAsMember = false,
  ) {
    const state = workspaceSecret();
    const browser = workspaceSecret();
    const input = {
      stateHash: workspaceTokenHash(state),
      browserHash: workspaceTokenHash(browser),
      now: now(),
    };
    await options.store.transaction((q) => beginGitHubAttributionSteps(q, binding, input));
    const target = new URL("https://github.com/login/oauth/authorize");
    target.search = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: `${origin}${CALLBACK}`,
      state,
      code_challenge: createHash("sha256").update(verifier(browser, state)).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    return {
      authorizeUrl: target.href,
      cookie: `${cookieName}=${browser}${pullRequestsAsMember ? AS_MEMBER : ""}; ${cookieAttributes}; Max-Age=600`,
    };
  }
  return {
    githubUserToken: (workspaceId: string, userId: string) =>
      grants?.token(workspaceId, userId) ?? Promise.resolve(null),
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (![PATH, CALLBACK].includes(url.pathname)) return null;
      if (
        url.origin !== origin ||
        (request.headers.has("host") &&
          request.headers.get("host")?.toLowerCase() !== url.host.toLowerCase())
      )
        return reply({ error: "Use the configured Paws origin." }, 403);
      if (
        (url.pathname === CALLBACK && request.method !== "GET") ||
        (url.pathname === PATH && !["GET", "POST", "DELETE"].includes(request.method))
      )
        return reply({ error: "Method not allowed" }, 405);
      const client = options.client();
      let access = await requestWorkspaceSession(options.store, request, now());
      if (!access) return reply({ error: "Sign in to Paws." }, 401);
      const selected =
        url.searchParams.get("workspaceId") ?? request.headers.get("x-paws-workspace");
      if (selected !== null && selected !== access.principal.workspaceId)
        return reply({ error: "Workspace access denied." }, 403);
      const binding: AttributionBinding = {
        workspaceId: access.principal.workspaceId,
        userId: access.principal.userId,
        sessionHash: access.session.tokenHash,
      };
      if (
        url.pathname === PATH &&
        request.method !== "GET" &&
        (request.headers.get("origin") !== origin || !validWorkspaceCsrf(request, access.session))
      )
        return reply({ error: "CSRF token required." }, 403);
      try {
        await options.refresh(binding.workspaceId, binding.userId);
        access = await requestWorkspaceSession(options.store, request, now());
        if (
          !access ||
          access.session.tokenHash !== binding.sessionHash ||
          access.principal.workspaceId !== binding.workspaceId
        )
          throw new Error("Session changed.");
        if (url.pathname === PATH && request.method === "GET")
          return reply({
            configured: client !== undefined,
            identity: await githubAttribution(options.store, binding.workspaceId, binding.userId),
            pullRequestsAsMember: {
              available: client !== undefined && grants !== undefined,
              enabled:
                client !== undefined &&
                ((await grants?.enabled(binding.workspaceId, binding.userId)) ?? false),
            },
          });
        await requireAttributionSession(options.store, binding, now());
        if (url.pathname === PATH) {
          if (request.method === "DELETE") {
            await revokeGitHubAttribution(options.store, binding, now());
            await grants?.clear(binding.workspaceId, binding.userId);
            return reply({ ok: true });
          }
          if (!client) return reply({ error: notConfigured }, 503);
          const body = await readWorkspaceJson(request);
          const asMember = record(body) ? body["pullRequestsAsMember"] : undefined;
          if (asMember === false && Object.keys(body as object).length === 1) {
            await grants?.clear(binding.workspaceId, binding.userId);
            return reply({ ok: true });
          }
          if (
            !record(body) ||
            Object.keys(body).length !== (asMember === undefined ? 1 : 2) ||
            body["consent"] !== true ||
            (asMember !== undefined && typeof asMember !== "boolean")
          )
            return reply(
              {
                error:
                  "Explicit consent to public commit and pull request attribution is required.",
              },
              400,
            );
          if (asMember === true && grants === undefined)
            return reply({ error: notConfigured }, 503);
          const started = await begin(client, binding, asMember === true);
          return reply({ authorizeUrl: started.authorizeUrl }, 200, {
            "set-cookie": started.cookie,
          });
        }
        const state = url.searchParams.get("state");
        const cookie = cookieValue(request, cookieName);
        const asMember = cookie?.endsWith(AS_MEMBER) === true;
        const browser = asMember ? cookie!.slice(0, -AS_MEMBER.length) : cookie;
        if (
          !state ||
          !browser ||
          !/^[A-Za-z0-9_-]{43}$/.test(state) ||
          !/^[A-Za-z0-9_-]{43}$/.test(browser)
        )
          throw new Error("Invalid request.");
        const { revision } = await consumeGitHubAttributionRequest(options.store, binding, {
          stateHash: workspaceTokenHash(state),
          browserHash: workspaceTokenHash(browser),
          now: now(),
        });
        if (!client) return reply({ error: notConfigured }, 503);
        const code = url.searchParams.get("code");
        if (url.searchParams.has("error") || !code || code.length > 4096)
          throw new Error("Authorization not completed.");
        const { grant, id, login, name } = await exchangeGitHubUser({
          client,
          code,
          redirectUri: `${origin}${CALLBACK}`,
          verifier: verifier(browser, state),
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
          fetch: http,
        });
        await options.refresh(binding.workspaceId, binding.userId);
        const saveIdentity = () =>
          saveGitHubAttribution(
            options.store,
            binding,
            { id, login, name, email: githubNoreplyEmail(id, login) },
            revision,
            now(),
          );
        await (asMember && grants
          ? grants.link(binding.workspaceId, binding.userId, id, grant, saveIdentity)
          : saveIdentity());
        return new Response(null, {
          status: 303,
          headers: {
            /* Security: Stored when the link started; checked against the allow-list once more
             * here.
             */
            location: `${origin}${ATTRIBUTION_SETTINGS_PATH}`,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "set-cookie": `${cookieName}=; ${cookieAttributes}; Max-Age=0`,
          },
        });
      } catch (caughtError3) {
        journalCaught(caughtError3, "github-attribution.handle.refresh", null);
        return reply(
          {
            error: "GitHub attribution could not be verified. Check membership and sign in again.",
          },
          403,
        );
      }
    },
  };
}

function verifier(browser: string, state: string) {
  return createHmac("sha256", browser).update(state).digest("base64url");
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function reply(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}
