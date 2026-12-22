import {
  workspaceMemberUsable,
  advanceGithubConnectionSteps,
  auditWorkspaceAccessSteps,
  claimGithubOAuthSteps,
  completeGithubOAuthSteps,
  emitJobReady,
  enqueueJobSteps,
  ensureGithubConnectionSteps,
  failGithubOAuthSteps,
  githubConnectionSteps,
  insertGithubOAuthSteps,
  latestGitHubDeliverySteps,
  listWorkspaceRepositoriesSteps,
  type Db,
  workspaceMemberSteps,
  type Q,
  type Steps,
} from "../db";
import {
  holdWorkspaceSessionSteps,
  isWorkspaceAdmin,
  requestWorkspaceSessionSteps,
  validWorkspaceCsrf,
  type RequestedWorkspaceSession,
} from "../workspace";
import { journalCaught } from "../journal";
import { discoverGitHubInstallation } from "./github-connect-status";
import {
  createGitHubStatusCache,
  everyLimited,
  type GitHubStatus,
  type GitHubStatusCache,
} from "./github-status-cache";
import { randomBytes, randomUUID } from "node:crypto";
import {
  createWorkspaceGitHubActivation,
  createGitHubInstallationCheck,
  githubAppAuthorization,
  hash,
  newGitHubOAuthSecret,
  verifyHostedGitHubApp,
  GitHubSetupRefusedError,
  type ActiveGitHubApp,
} from "../auth";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  envSetting,
  envSettingRefusal,
  gitHubAppSources,
  loadGitHubAppCredentials,
  saveGitHubWebhookSecrets,
  savedGitHubWebhookSecrets,
} from "../config";
import { refreshStoredSecrets, saveSecret, storedSecrets } from "../credentials";
import {
  GitHubHttpError,
  createFetchGitHubClient,
  signAppJwt,
  INSTALLATION_PERMISSIONS,
} from "../github";
import { GITHUB_APP_EVENTS } from "../doctor";
import { readWorkspaceJson } from "../workspace";
import { dashboardUrl } from "../dashboard-links";

const START = "/api/workspaces/github-connect";
const APP = "/api/workspaces/github-app";
const CALLBACK = "/auth/github-app/callback";
const ROTATE = "/api/workspaces/github-app/webhook-secret";
let rotation: Promise<unknown> = Promise.resolve();
type Intent = {
  app: ActiveGitHubApp;
  verifier: string;
  installationId: string;
  repositories: string[];
  scope: string;
};
export function createHostedGitHubConnect(options: {
  store: Db;
  home: string;
  env: Record<string, string | undefined>;
  origin: string;
  fetch?: typeof fetch;
  now?: () => number;
  cache?: GitHubStatusCache;
}) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const cache = options.cache ?? createGitHubStatusCache(0);
  const origin = new URL(options.origin).origin;
  if (new URL(origin).protocol !== "https:")
    throw new Error("Hosted GitHub connect requires HTTPS.");
  const activation = createWorkspaceGitHubActivation(store, options.home, options.env);
  return async (
    request: Request,
    signedInAs?: RequestedWorkspaceSession | null,
  ): Promise<Response | null> => {
    const url = new URL(request.url);
    if (![START, CALLBACK, APP, ROTATE].includes(url.pathname)) return null;
    const access =
      signedInAs ?? (await store.run((q) => requestWorkspaceSessionSteps(q, request, now())));
    const selected = url.searchParams.get("workspaceId") ?? request.headers.get("x-paws-workspace");
    function* permittedSteps(q: Q) {
      const current = yield* holdWorkspaceSessionSteps(q, request, now());
      const member = access
        ? yield* workspaceMemberSteps(q, access.principal.workspaceId, access.principal.userId)
        : null;
      return Boolean(
        access &&
        current?.session.tokenHash === access.session.tokenHash &&
        workspaceMemberUsable(member) &&
        isWorkspaceAdmin(member.role),
      );
    }
    const permitted = () => store.run(permittedSteps);
    const auditSteps = (q: Q, action: string) =>
      auditWorkspaceAccessSteps(q, {
        workspaceId: access?.principal.workspaceId ?? null,
        userId: access?.principal.userId ?? null,
        action,
        subject: url.pathname,
        now: now(),
      });
    const audit = (action: string) => store.run((q) => auditSteps(q, action));
    function* administratorSteps(q: Q) {
      const member = access
        ? yield* workspaceMemberSteps(q, access.principal.workspaceId, access.principal.userId)
        : null;
      return Boolean(workspaceMemberUsable(member) && isWorkspaceAdmin(member.role));
    }
    const administrator = () => store.run(administratorSteps);
    const signedIn = async () => {
      const current = await store.run((q) => requestWorkspaceSessionSteps(q, request, now()));
      return access && current?.session.tokenHash === access.session.tokenHash;
    };
    function* deniedSteps(q: Q): Steps<Response> {
      yield* auditSteps(q, "access.denied");
      return Response.json(
        (yield* administratorSteps(q))
          ? { code: "reauth_required", error: "Sign in again to connect GitHub." }
          : {
              code: "admin_required",
              error: "Ask a workspace admin to install and connect the GitHub App.",
            },
        { status: 403 },
      );
    }
    const denied = () => store.run(deniedSteps);
    async function rotateWebhookSecret(): Promise<Response> {
      const reply = (body: unknown, status = 200) =>
        Response.json(body, { status, headers: { "cache-control": "no-store" } });
      const refusal = envSettingRefusal(options.env, "github", ["webhookSecret"]);
      if (refusal !== null) return reply({ error: refusal }, 409);
      const app = loadGitHubAppCredentials(options.home, options.env);
      if (!app?.privateKeyPem) return reply({ error: "Set up the GitHub App first." }, 409);
      if (storedSecrets() === null)
        return reply({ error: "The database secret store is unavailable." }, 503);
      const client = createFetchGitHubClient((target, init) =>
        (options.fetch ?? fetch)(String(target), { ...init, signal: AbortSignal.timeout(30000) }),
      );
      const send = async (secret: string) => {
        try {
          const token = signAppJwt(app.appId, app.privateKeyPem!);
          const sent = {
            method: "PATCH" as const,
            path: "/app/hook/config",
            token,
            body: { secret },
          };
          return (await client.request(sent)).status === 200;
        } catch (caught) {
          journalCaught(caught, "github-connect.rotateWebhookSecret.send", null);
          return false;
        }
      };
      await refreshStoredSecrets();
      const saved = savedGitHubWebhookSecrets(options.home);
      const refused = () =>
        reply({ error: "A previous rotation is still pending. Try again." }, 409);
      if (saved.rotatingUntil > now()) return refused();
      const until = now() + 120000;
      let state: Record<"webhookSecret" | "pendingWebhookSecret", string | null> = saved;
      const save = async (next: typeof state, lease: boolean) => {
        try {
          await saveGitHubWebhookSecrets(options.home, {
            ...next,
            rotatingUntil: lease ? until : undefined,
          });
          state = next;
          return true;
        } catch (caught) {
          journalCaught(caught, "github-connect.rotateWebhookSecret.save", null);
          return false;
        }
      };
      if (!(await save(state, true))) return refused();
      try {
        const pending = state.pendingWebhookSecret;
        const settled = { webhookSecret: pending, pendingWebhookSecret: null };
        if (pending !== null && !((await send(pending)) && (await save(settled, true))))
          return refused();
        const next = randomBytes(32).toString("hex");
        if (!(await save({ webhookSecret: state.webhookSecret, pendingWebhookSecret: next }, true)))
          return reply({ error: "Paws could not save the new webhook secret. Try again." }, 503);
        if (!(await send(next)))
          return reply({ error: "GitHub refused the new secret. Retry." }, 502);
        if (!(await save({ webhookSecret: next, pendingWebhookSecret: null }, false)))
          return reply({ error: "Rotation is pending. Retry." }, 503);
        await audit("github.webhook_secret.rotated");
        return reply({ rotated: true });
      } finally {
        await save(state, false);
      }
    }
    const repositoriesOf = (workspaceId: string) =>
      store.run((q) => listWorkspaceRepositoriesSteps(q, workspaceId));
    if (
      url.origin !== origin ||
      (request.headers.has("host") && request.headers.get("host") !== url.host) ||
      !(await signedIn()) ||
      (selected !== null && selected !== access!.principal.workspaceId)
    )
      return denied();
    if (url.pathname !== CALLBACK && !(await administrator())) return denied();
    if (url.pathname === APP) {
      const configured = () => loadGitHubAppCredentials(options.home, options.env) !== null;
      const reply = (body: unknown, status = 200) =>
        Response.json(body, { status, headers: { "cache-control": "no-store" } });
      if (request.method === "GET")
        return reply({
          configured: configured(),
          canManage: true,
          webhookUrl: origin + "/webhooks/github",
          permissions: INSTALLATION_PERMISSIONS,
          events: GITHUB_APP_EVENTS,
          sources: gitHubAppSources(options.home, options.env),
        });
      if (
        request.method !== "POST" ||
        request.headers.get("origin") !== origin ||
        !validWorkspaceCsrf(request, access!.session) ||
        !(await permitted())
      )
        return denied();
      if (configured()) return reply({ error: "The GitHub App is already configured." }, 409);
      if (storedSecrets() === null)
        return reply({ error: "The database secret store is unavailable." }, 503);
      const fields = ["appId", "privateKeyPem", "webhookSecret", "clientId", "clientSecret"];
      const envField = (field: string) =>
        (field === "privateKeyPem" ? "privateKeyPath" : field) as "appId";
      const fromEnv = (field: string) => envSetting(options.env, "github", envField(field));
      let input: Record<string, string>;
      let saved: Record<string, string>;
      let refusal: string | null;
      try {
        const body = await readWorkspaceJson(request);
        if (
          !body ||
          typeof body !== "object" ||
          Array.isArray(body) ||
          Object.keys(body).some((key) => !fields.includes(key)) ||
          fields.some((field) => {
            const value = (body as Record<string, unknown>)[field];
            return fromEnv(field) && value === undefined
              ? false
              : typeof value !== "string" || !value.trim();
          })
        )
          throw new Error();
        const submitted = body as Record<string, string>;
        refusal = envSettingRefusal(
          options.env,
          "github",
          fields.filter((field) => submitted[field] !== undefined).map(envField),
        );
        saved = Object.fromEntries(fields.flatMap((f) => (fromEnv(f) ? [] : [[f, submitted[f]!]])));
        input = Object.fromEntries(fields.map((f) => [f, fromEnv(f) ?? submitted[f]!]));
        if (fromEnv("privateKeyPem"))
          input.privateKeyPem = readFileSync(input.privateKeyPem!, "utf8");
        if (!/^[1-9][0-9]{0,19}$/.test(input.appId!)) throw new Error();
      } catch {
        return reply(
          {
            error:
              "Enter an App ID, PEM private key, webhook secret, OAuth client ID and client secret.",
          },
          400,
        );
      }
      let token: string;
      try {
        token = signAppJwt(input.appId!, input.privateKeyPem!);
      } catch {
        return reply({ error: "The private key must be a valid RSA PEM private key." }, 400);
      }
      const client = createFetchGitHubClient((target, init) =>
        (options.fetch ?? fetch)(String(target), {
          ...init,
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
        }),
      );
      try {
        const response = await client.request({ method: "GET", path: "/app", token });
        if (response.status !== 200) throw new GitHubHttpError(response);
        const app = response.body as { id?: number; client_id?: string; message?: string };
        if (String(app.id) !== input.appId || app.client_id !== input.clientId)
          return reply(
            { error: "The App ID and OAuth client ID must belong to the same GitHub App." },
            400,
          );
      } catch (error) {
        if (error instanceof GitHubHttpError && error.status < 500)
          return reply(
            {
              error: [input.privateKeyPem!, input.clientSecret!, input.webhookSecret!].reduce(
                (text, secret) => text.replaceAll(secret, "[redacted]"),
                error.message,
              ),
            },
            400,
          );
        return reply({ error: "GitHub could not be reached. Try again." }, 503);
      }
      if (!(await permitted())) return denied();
      if (configured()) return reply({ error: "The GitHub App is already configured." }, 409);
      await saveSecret(
        join(options.home, "secrets", "github-browser-app.json"),
        JSON.stringify({
          ...saved,
          privateKeyPath: join(options.home, "secrets", "github-app.pem"),
          installationId: null,
        }),
        true,
      );
      return refusal === null ? reply({ configured: true }) : reply({ error: refusal }, 409);
    }
    if (url.pathname === ROTATE) {
      if (
        request.method !== "POST" ||
        request.headers.get("origin") !== origin ||
        !validWorkspaceCsrf(request, access!.session) ||
        !(await permitted())
      )
        return denied();
      const run = rotation.then(rotateWebhookSecret);
      rotation = run.catch(() => undefined);
      return run;
    }
    if (request.method !== "GET") cache.clear(access!.principal.workspaceId);
    if (url.pathname === START && request.method === "GET") {
      let app: ActiveGitHubApp;
      try {
        app = activation.template();
      } catch (caughtError1) {
        journalCaught(caughtError1, "github-connect.createHostedGitHubConnect.template", null);
        return Response.json(
          {
            status: "setup_required",
            canManage: true,
            requiresSignIn: !(await permitted()),
          },
          { headers: { "cache-control": "no-store" } },
        );
      }
      const workspaceId = access!.principal.workspaceId;
      const scope = JSON.stringify(await repositoriesOf(workspaceId));
      const repositories = [
        ...new Set((await repositoriesOf(workspaceId)).map((entry) => entry.repository)),
      ];
      const connection = await store.run((q) => githubConnectionSteps(q, workspaceId));
      const key = hash(
        JSON.stringify([scope, connection?.installation_id, connection?.generation, app]),
      );
      const reply = async (github: GitHubStatus) =>
        Response.json(
          {
            ...github,
            canManage: true,
            requiresSignIn: !(await permitted()),
            lastDelivery: await store.run(latestGitHubDeliverySteps),
          },
          { headers: { "cache-control": "no-store" } },
        );
      const cached = cache.get(workspaceId, key, now());
      if (cached) return reply(cached);
      try {
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30000)]);
        const discovered = await discoverGitHubInstallation(
          app,
          repositories,
          signal,
          options.fetch,
        );
        const expected = repositories.map((name) => name.toLowerCase()).sort();
        const approved: unknown = connection ? JSON.parse(connection.repositories) : null;
        let connected = Boolean(
          connection?.secret_id &&
          connection.installation_id === discovered.installationId &&
          Array.isArray(approved) &&
          JSON.stringify(
            approved
              .map((name: unknown) => (typeof name === "string" ? name.toLowerCase() : null))
              .sort(),
          ) === JSON.stringify(expected),
        );
        if (connected) {
          const check = createGitHubInstallationCheck({
            home: options.home,
            env: options.env,
            fetch: options.fetch,
            resolve: (repository) => activation.resolve(repository),
          });
          connected = await everyLimited(repositories, 8, (repository) =>
            check(repository, "write", signal),
          );
        }
        if (!(await signedIn())) return await denied();
        if (
          JSON.stringify(await repositoriesOf(workspaceId)) !== scope ||
          JSON.stringify(activation.template()) !== JSON.stringify(app)
        )
          return Response.json(
            { error: "Workspace access changed. Refresh to check GitHub again." },
            { status: 409 },
          );
        return await reply(
          cache.set(workspaceId, key, now(), {
            status: !repositories.length
              ? "needs_repositories"
              : !discovered.installed
                ? "needs_installation"
                : !discovered.permissions
                  ? "needs_access"
                  : connected
                    ? "connected"
                    : "needs_connection",
            installationUrl: discovered.installationUrl,
            repositoryCount: repositories.length,
          }),
        );
      } catch (caughtError2) {
        journalCaught(caughtError2, "github-connect.createHostedGitHubConnect.any", null);
        if (!(await signedIn())) return denied();
        return Response.json(
          {
            error:
              "GitHub access could not be checked. Try again or ask a workspace admin to review the App installation.",
          },
          { status: 503 },
        );
      }
    }
    if (!(await permitted())) return denied();
    if (url.pathname === START) {
      if (
        request.method !== "POST" ||
        request.headers.get("origin") !== origin ||
        !validWorkspaceCsrf(request, access!.session)
      )
        return denied();
      const reader = request.body?.getReader();
      if (!reader) return Response.json({ error: "Choose an installation ID." }, { status: 400 });
      const chunks: Uint8Array[] = [];
      let length = 0;
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.byteLength;
        if (length > 4096) {
          await reader.cancel();
          break;
        }
        chunks.push(next.value);
      }
      const body = Buffer.concat(chunks).toString("utf8");
      if (length > 4096)
        return Response.json({ error: "Invalid installation intent." }, { status: 400 });
      let installationId: unknown;
      try {
        const input: unknown = JSON.parse(body);
        if (
          typeof input !== "object" ||
          input === null ||
          Array.isArray(input) ||
          Object.keys(input).some((key) => key !== "installationId")
        )
          throw new Error();
        installationId = (input as { installationId?: unknown }).installationId;
        if (
          installationId !== undefined &&
          (typeof installationId !== "string" || !/^[1-9][0-9]{0,19}$/.test(installationId))
        )
          throw new Error();
      } catch (caughtError3) {
        journalCaught(caughtError3, "github-connect.createHostedGitHubConnect.parse", null);
        return Response.json(
          { error: "The connection request is invalid. Refresh and try again." },
          { status: 400 },
        );
      }
      if (!(await permitted())) return denied();
      const initialRepositories = await repositoriesOf(access!.principal.workspaceId);
      const initialScope = JSON.stringify(initialRepositories);
      let discoveredApp: ActiveGitHubApp | undefined;
      if (installationId === undefined) {
        const repositories = [...new Set(initialRepositories.map((entry) => entry.repository))];
        if (!repositories.length)
          return Response.json(
            { error: "Ask a workspace admin to add repositories first." },
            { status: 409 },
          );
        try {
          discoveredApp = activation.template();
        } catch (caughtError4) {
          journalCaught(caughtError4, "github-connect.createHostedGitHubConnect.template", null);
          return Response.json(
            {
              error:
                "Ask the Paws operator to configure the GitHub App on the server, then restart Paws.",
            },
            { status: 503 },
          );
        }
        try {
          const discovered = await discoverGitHubInstallation(
            discoveredApp,
            repositories,
            AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
            options.fetch,
          );
          if (!(await permitted())) return await denied();
          if (
            JSON.stringify(await repositoriesOf(access!.principal.workspaceId)) !== initialScope ||
            JSON.stringify(activation.template()) !== JSON.stringify(discoveredApp)
          )
            return Response.json(
              { error: "Workspace access changed. Refresh and try again." },
              { status: 409 },
            );
          if (!discovered.installed || !discovered.permissions)
            return Response.json(
              { installationUrl: discovered.installationUrl },
              { headers: { "cache-control": "no-store" } },
            );
          installationId = discovered.installationId;
        } catch (caughtError5) {
          journalCaught(
            caughtError5,
            "github-connect.createHostedGitHubConnect.discoverGitHubInstallation",
            null,
          );
          if (!(await permitted())) return denied();
          return Response.json(
            {
              error:
                "GitHub access could not be checked. Try again or ask a workspace admin to review the App installation.",
            },
            { status: 503 },
          );
        }
      }
      if (typeof installationId !== "string")
        return Response.json({ error: "Install the GitHub App first." }, { status: 409 });
      const repositories = [...new Set(initialRepositories.map((entry) => entry.repository))];
      if (!repositories.length)
        return Response.json(
          { error: "An owner must approve workspace repositories first." },
          { status: 409 },
        );
      let app: ActiveGitHubApp;
      try {
        app = activation.template();
      } catch (caughtError6) {
        journalCaught(caughtError6, "github-connect.createHostedGitHubConnect.template", null);
        return Response.json(
          {
            error:
              "Ask the Paws operator to configure the GitHub App on the server, then restart Paws.",
          },
          { status: 503 },
        );
      }
      if (discoveredApp && JSON.stringify(app) !== JSON.stringify(discoveredApp))
        return Response.json(
          { error: "GitHub setup changed. Refresh and try again." },
          { status: 409 },
        );
      const secret = newGitHubOAuthSecret();
      const intent: Intent = {
        app,
        verifier: secret.verifier,
        installationId,
        repositories,
        scope: initialScope,
      };
      try {
        await activation.save(secret.id, intent);
      } catch (caught) {
        journalCaught(caught, "github-connect.createHostedGitHubConnect.save", null);
        return Response.json(
          { error: "Paws could not save the GitHub connection. Try again." },
          { status: 503 },
        );
      }
      const started = { inserted: false };
      try {
        return await store.transaction(function* (q) {
          if (!(yield* permittedSteps(q))) return yield* deniedSteps(q);
          const workspaceId = access!.principal.workspaceId;
          const scope = JSON.stringify(yield* listWorkspaceRepositoriesSteps(q, workspaceId));
          if (scope !== initialScope)
            return Response.json(
              { error: "Workspace access changed. Refresh and try again." },
              { status: 409 },
            );
          yield* ensureGithubConnectionSteps(q, workspaceId);
          const generation = (yield* githubConnectionSteps(q, workspaceId))!.generation;
          yield* insertGithubOAuthSteps(q, {
            stateHash: hash(secret.state),
            workspaceId,
            userId: access!.principal.userId,
            sessionHash: access!.session.tokenHash,
            secretId: secret.id,
            expectedGeneration: generation,
            intent: JSON.stringify({ appId: app.appId, installationId, scope }),
            expiresAt: now() + 600000,
          });
          yield* auditSteps(q, "github.connect.started");
          started.inserted = true;
          return Response.json(
            {
              authorizationUrl: githubAppAuthorization({
                clientId: app.clientId,
                redirectUri: origin + CALLBACK,
                state: secret.state,
                verifier: secret.verifier,
              }),
            },
            { headers: { "cache-control": "no-store" } },
          );
        });
      } catch (error) {
        started.inserted = false;
        throw error;
      } finally {
        if (!started.inserted) await activation.remove(secret.id);
      }
    }
    if (request.method !== "GET") return denied();
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    if (
      !state ||
      !code ||
      state.length > 128 ||
      code.length > 4096 ||
      url.searchParams.has("error")
    )
      return denied();
    const requester = {
      workspaceId: access!.principal.workspaceId,
      userId: access!.principal.userId,
      sessionHash: access!.session.tokenHash,
    };
    const pending = await store.transaction((q) =>
      claimGithubOAuthSteps(q, hash(state), requester, now()),
    );
    if (!pending) return denied();
    try {
      const intent = activation.read<Intent>(pending.secret_id);
      const human = await verifyHostedGitHubApp({
        ...intent,
        code,
        redirectUri: origin + CALLBACK,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
      const secretId = randomUUID();
      await activation.save(secretId, { ...intent.app, installationId: intent.installationId });
      const job = { ready: false };
      const response = await store.transaction(function* (q) {
        const currentApp = activation.template();
        if (
          currentApp.appId !== intent.app.appId ||
          currentApp.clientId !== intent.app.clientId ||
          currentApp.privateKeyPem !== intent.app.privateKeyPem ||
          !(yield* permittedSteps(q)) ||
          pending.expires_at <= now() ||
          JSON.stringify(yield* listWorkspaceRepositoriesSteps(q, pending.workspace_id)) !==
            intent.scope
        )
          return yield* deniedSteps(q);
        if (
          !(yield* advanceGithubConnectionSteps(q, {
            workspaceId: pending.workspace_id,
            expectedGeneration: pending.expected_generation,
            secretId,
            actorId: pending.user_id,
            installationId: intent.installationId,
            repositories: intent.repositories,
          }))
        )
          return Response.json(
            { error: "A newer connection is already active. Start again." },
            { status: 409 },
          );
        yield* completeGithubOAuthSteps(q, pending.state_hash);
        yield* auditWorkspaceAccessSteps(q, {
          workspaceId: pending.workspace_id,
          userId: pending.user_id,
          action: "github.connect.activated",
          subject: `${intent.app.appId}:${intent.installationId}:${human.id}`,
          now: now(),
        });
        yield* enqueueJobSteps(q, { queue: "github.auth.recover", now: now() });
        job.ready = true;
        return new Response(null, {
          status: 303,
          headers: {
            location: dashboardUrl(origin, "/settings/integrations"),
            "cache-control": "no-store",
          },
        });
      });
      if (job.ready) emitJobReady(store);
      return response;
    } catch (caughtError7) {
      journalCaught(caughtError7, "github-connect.createHostedGitHubConnect.read", null);
      await store.run((q) => failGithubOAuthSteps(q, pending.state_hash, false));
      await audit("github.connect.failed");
      return Response.json(
        {
          error:
            caughtError7 instanceof GitHubSetupRefusedError
              ? caughtError7.message
              : "GitHub connection could not be verified. Start again.",
        },
        { status: 409 },
      );
    }
  };
}
