import { isCodeHostError } from "../plugins";
import {
  workspaceMemberUsable,
  readSecretSteps,
  localOwnerSteps,
  advanceGithubConnectionSteps,
  auditWorkspaceAccessSteps,
  claimGithubOAuthSteps,
  completeGithubOAuthSteps,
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
  beginGitHubAppRotation,
  saveGitHubAppSteps,
  holdWorkspaceSessionSteps,
  isWorkspaceAdmin,
  requestWorkspaceSessionSteps,
  validWorkspaceCsrf,
  type WorkspaceMode,
} from "../workspace";
import { mapLimited } from "../core";
import { journalCaught } from "../journal";
import { GITHUB_APP_CALLBACK, gitHubAppMissing } from "../workspace";
import type { GitHubSetupCalls, HostRepositorySetup, RepositoryWithoutAccess } from "../plugins";
import { gitHubSetupOrigin } from "./github-setup-origin";
import {
  createGitHubStatusCache,
  type GitHubStatus,
  type GitHubStatusCache,
} from "./github-status-cache";
import { randomBytes, randomUUID } from "node:crypto";
import {
  createWorkspaceGitHubActivation,
  githubAppAuthorization,
  hash,
  newGitHubOAuthSecret,
  authorizeHostedGitHubUser,
  SetupRefusedError,
  type ActiveGitHubApp,
} from "../auth";
import { join } from "node:path";
import {
  GITHUB_APP_RECORD,
  validateGitHubAppFields,
  type GitHubAppFields,
  gitHubAppSources,
  loadGitHubAppCredentials,
  saveGitHubWebhookSecrets,
  savedGitHubWebhookSecrets,
} from "../config";
import { refreshStoredSecrets, storedSecrets } from "../credentials";
import { readWorkspaceJson } from "../workspace";
import { dashboardUrl } from "../dashboard-links";

const START = "/api/workspaces/github-connect";
const APP = "/api/workspaces/github-app";
const CALLBACK = GITHUB_APP_CALLBACK;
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
  origin: string;
  mode?: WorkspaceMode;
  /* Why: GitHub reaches a local Paws at another address than its owner does. Null when it has none. */
  webhookOrigin?: string | null;
  github: GitHubSetupCalls;
  repositories: HostRepositorySetup;
  /* Invariant: The dashboard page where the connection started. */
  page: string;
  fetch?: typeof fetch;
  now?: () => number;
  cache?: GitHubStatusCache;
}) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const cache = options.cache ?? createGitHubStatusCache(0);
  const origin = gitHubSetupOrigin(options.origin, options.mode);
  const webhookOrigin = options.webhookOrigin === undefined ? origin : options.webhookOrigin;
  const activation = createWorkspaceGitHubActivation(store, options.home);
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (![START, CALLBACK, APP, ROTATE].includes(url.pathname)) return null;
    const access = await store.run((q) => requestWorkspaceSessionSteps(q, request, now()));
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
      await refreshStoredSecrets();
      const app = loadGitHubAppCredentials(options.home);
      if (!app?.privateKeyPem) return reply({ error: "Set up the GitHub App first." }, 409);
      if (storedSecrets() === null)
        return reply({ error: "The database secret store is unavailable." }, 503);
      const signingApp = { ...app, privateKeyPem: app.privateKeyPem };
      const send = async (secret: string) => {
        try {
          const signal = AbortSignal.timeout(30000);
          return await options.github.saveWebhookSecret(signingApp, secret, signal);
        } catch (caught) {
          journalCaught(caught, "github-connect.rotateWebhookSecret.send", null);
          return false;
        }
      };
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
      const stored = await store.run((q) => readSecretSteps(q, GITHUB_APP_RECORD));
      await refreshStoredSecrets();
      const previous = loadGitHubAppCredentials(options.home);
      const reply = (body: unknown, status = 200) =>
        Response.json(body, { status, headers: { "cache-control": "no-store" } });
      if (request.method === "GET")
        return reply({
          configured: previous !== null,
          needsPrivateKey: !previous?.privateKeyPem,
          needsWebhookSecret: !previous?.webhookSecret,
          appId: previous?.appId,
          clientId: previous?.clientId,
          canManage: true,
          webhookUrl: webhookOrigin === null ? null : webhookOrigin + "/webhooks/github",
          permissions: options.github.permissions,
          events: options.github.events,
          sources: gitHubAppSources(options.home),
        });
      if (
        request.method !== "POST" ||
        request.headers.get("origin") !== origin ||
        !validWorkspaceCsrf(request, access!.session) ||
        !(await permitted())
      )
        return denied();
      if (storedSecrets() === null)
        return reply({ error: "The database secret store is unavailable." }, 503);
      const webhook = savedGitHubWebhookSecrets(options.home);
      if (webhook.rotatingUntil > now())
        return reply({ error: "Finish rotating the webhook secret first." }, 409);
      let input: GitHubAppFields;
      try {
        const body = await readWorkspaceJson(request);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
        input = validateGitHubAppFields({
          ...(previous && {
            privateKeyPem: previous.privateKeyPem,
            clientSecret: previous.clientSecret,
            webhookSecret: previous.webhookSecret,
          }),
          ...body,
        });
      } catch {
        return reply(
          {
            error:
              "Enter an App ID, RSA private key in PEM format, webhook secret, OAuth client ID and client secret.",
          },
          400,
        );
      }
      if (previous && input.clientId !== previous.clientId)
        return reply({ error: "Use the same OAuth client ID." }, 409);
      if (previous?.webhookSecret && input.webhookSecret !== previous.webhookSecret)
        return reply({ error: "Rotate the webhook secret separately." }, 409);
      try {
        const app = await options.github.registration(
          { appId: input.appId, privateKeyPem: input.privateKeyPem },
          AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
        );
        if (app.appId !== input.appId || app.clientId !== input.clientId)
          return reply(
            { error: "The App ID and OAuth client ID must belong to the same GitHub App." },
            400,
          );
      } catch (error) {
        if (isCodeHostError(error) && error.code === "refused")
          return reply(
            {
              error: [input.privateKeyPem, input.clientSecret, input.webhookSecret].reduce(
                (text, secret) => text.replaceAll(secret, "[redacted]"),
                error.message,
              ),
            },
            400,
          );
        return reply({ error: "GitHub could not be reached. Try again." }, 503);
      }
      const proposed = {
        fields: input,
        sessionHash: access!.session.tokenHash,
        version: stored?.version ?? null,
      };
      if (options.mode === "local") {
        // Security: A local owner never signs in with GitHub. Recheck and hold the owner's session through the write.
        try {
          const response = await store.transaction(function* (q) {
            const owner = yield* localOwnerSteps(q);
            if (
              !owner ||
              owner.workspaceId !== access!.principal.workspaceId ||
              owner.userId !== access!.principal.userId ||
              !(yield* permittedSteps(q))
            )
              return yield* deniedSteps(q);
            yield* saveGitHubAppSteps(q, proposed, join(options.home, "secrets"), now());
            yield* auditSteps(q, "github.app.configured");
            return reply({ configured: true });
          });
          await refreshStoredSecrets();
          return response;
        } catch {
          return reply(
            { error: "Could not save the GitHub App. Reload Integrations and try again." },
            409,
          );
        }
      }
      if (!(await permitted())) return denied();
      // Security: Commit only after GitHub accepts the proposed OAuth secret for this admin.
      const start = await beginGitHubAppRotation(store, {
        ...proposed,
        origin,
        secretsDir: join(options.home, "secrets"),
        now: now(),
      });
      if (start.status !== 303) return start;
      const response = reply({ redirect: start.headers.get("location") });
      response.headers.set("set-cookie", start.headers.get("set-cookie")!);
      return response;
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
        const discovered = await options.repositories.discover(app, repositories, signal);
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
        let withoutAccess: readonly RepositoryWithoutAccess[] = discovered.withoutAccess;
        if (connected && !withoutAccess.length) {
          const check = options.github.check((repository) => activation.resolve(repository));
          const passed = await mapLimited(repositories, 8, (repository) =>
            check(repository, "write", signal),
          );
          withoutAccess = repositories.flatMap((repository, index) =>
            passed[index] ? [] : [{ repository, missingPermissions: [] }],
          );
          connected = !withoutAccess.length;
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
                : discovered.withoutAccess.length
                  ? "needs_access"
                  : connected
                    ? "connected"
                    : "needs_connection",
            installationUrl: discovered.installationUrl,
            repositoryCount: repositories.length,
            withoutAccess,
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
            { error: gitHubAppMissing(options.mode === "local") },
            { status: 503 },
          );
        }
        try {
          const discovered = await options.repositories.discover(
            discoveredApp,
            repositories,
            AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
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
          if (!discovered.installed || discovered.withoutAccess.length)
            return Response.json(
              { installationUrl: discovered.installationUrl },
              { headers: { "cache-control": "no-store" } },
            );
          installationId = discovered.installationId;
        } catch (caughtError5) {
          journalCaught(caughtError5, "github-connect.createHostedGitHubConnect.discover", null);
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
          { error: gitHubAppMissing(options.mode === "local") },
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
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30000)]);
      const human = await authorizeHostedGitHubUser({
        ...intent,
        code,
        redirectUri: origin + CALLBACK,
        signal,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
      const refused = await options.repositories.verify(
        { ...intent.app, installationId: intent.installationId },
        intent.repositories,
        human.token,
        signal,
      );
      if (refused)
        throw new SetupRefusedError(refused.reason, refused.repository, {
          label: "GitHub",
          app: "GitHub App",
        });
      const secretId = randomUUID();
      await activation.save(secretId, { ...intent.app, installationId: intent.installationId });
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
        return new Response(null, {
          status: 303,
          headers: {
            location: dashboardUrl(origin, options.page),
            "cache-control": "no-store",
          },
        });
      });
      return response;
    } catch (caughtError7) {
      journalCaught(caughtError7, "github-connect.createHostedGitHubConnect.read", null);
      await store.run((q) => failGithubOAuthSteps(q, pending.state_hash, false));
      await audit("github.connect.failed");
      return Response.json(
        {
          error:
            caughtError7 instanceof SetupRefusedError
              ? caughtError7.message
              : "GitHub connection could not be verified. Start again.",
        },
        { status: 409 },
      );
    }
  };
}
