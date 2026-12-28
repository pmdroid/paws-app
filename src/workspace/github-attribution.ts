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
import { GITHUB_ATTRIBUTION_CALLBACK, gitHubAppMissing } from "./github-callbacks";
import { exchangeGitHubUser, githubNoreplyEmail } from "./github-identity";
import { createGitHubUserGrants } from "./github-user-grant";
import {
  cookieValue,
  requestWorkspaceSession,
  validWorkspaceCsrf,
  workspaceSecret,
  workspaceTokenHash,
} from "./session";

export const GITHUB_ATTRIBUTION_PATH = "/api/workspaces/github-attribution";
const PATH = GITHUB_ATTRIBUTION_PATH;
const CALLBACK = GITHUB_ATTRIBUTION_CALLBACK;
const AS_MEMBER = ".pr";

export function createGitHubAttributionLink(options: {
  store: Db;
  origin: string;
  client?: { clientId: string; clientSecret: string };
  local?: boolean;
  refresh: (workspaceId: string, userId: string) => Promise<void>;
  secretsDir?: string;
  fetch?: typeof fetch;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const http = options.fetch ?? fetch;
  const notConfigured = gitHubAppMissing(options.local);
  const { origin, protocol } = new URL(options.origin);
  // Why: A browser keeps a `Secure` cookie only from HTTPS. Only a local Paws opens without it.
  const [cookieName, cookieAttributes] =
    protocol === "https:"
      ? ["__Host-paws-attribution", "Path=/; Secure; HttpOnly; SameSite=Lax"]
      : ["paws-attribution", "Path=/; HttpOnly; SameSite=Lax"];
  if (options.client && (!options.client.clientId || !options.client.clientSecret))
    throw new Error("Configured GitHub App client metadata is required.");
  const { client: appClient, secretsDir } = options;
  const grants =
    appClient && secretsDir !== undefined
      ? createGitHubUserGrants({ ...options, client: appClient, secretsDir, fetch: http, now })
      : undefined;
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
    configured: options.client !== undefined,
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
            configured: options.client !== undefined,
            identity: await githubAttribution(options.store, binding.workspaceId, binding.userId),
            pullRequestsAsMember: {
              available: grants !== undefined,
              enabled: (await grants?.enabled(binding.workspaceId, binding.userId)) ?? false,
            },
          });
        await requireAttributionSession(options.store, binding, now());
        if (url.pathname === PATH) {
          if (request.method === "DELETE") {
            await revokeGitHubAttribution(options.store, binding, now());
            await grants?.clear(binding.workspaceId, binding.userId);
            return reply({ ok: true });
          }
          if (!options.client) return reply({ error: notConfigured }, 503);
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
          const started = await begin(options.client, binding, asMember === true);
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
        if (!options.client) return reply({ error: notConfigured }, 503);
        const code = url.searchParams.get("code");
        if (url.searchParams.has("error") || !code || code.length > 4096)
          throw new Error("Authorization not completed.");
        const { grant, id, login, name } = await exchangeGitHubUser({
          client: options.client,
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
