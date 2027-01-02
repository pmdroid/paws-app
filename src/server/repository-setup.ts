import { ContractBodyError, ContractResponseError, readBody, send } from "../http-contract";
import { hostedPolicy } from "./repositories/policy";
import { repositorySetupContracts as routes } from "./repositories";
import { journalCaught } from "../journal";
import { randomUUID } from "node:crypto";
import {
  createWorkspaceGitHubActivation,
  hash,
  newGitHubOAuthSecret,
  SetupRefusedError,
  type ActiveGitHubApp,
} from "../auth";
import {
  advanceGithubConnectionSteps,
  auditWorkspaceAccessSteps,
  claimGithubOAuthSteps,
  completeGithubOAuthSteps,
  deleteGithubOAuthSteps,
  ensureGithubConnectionSteps,
  expiredGithubOAuthSteps,
  failGithubOAuthSteps,
  githubConnectionSteps,
  githubOAuthStateExistsSteps,
  insertGithubOAuthSteps,
  latestCompleteGithubOAuthSteps,
  updateGithubOAuthIntentSteps,
  listWorkspaceRepositoriesSteps,
  replaceWorkspaceRepositoriesSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import {
  GITHUB_APP_CALLBACK,
  holdWorkspaceSessionSteps,
  readWorkspaceJson,
  requestWorkspaceSessionSteps,
  validWorkspaceCsrf,
  type WorkspaceMode,
} from "../workspace";
import type { GitHubStatusCache } from "./github-status-cache";
import type { CodeHostPlugin, HostRepositorySetup, CodeHost, HostConnection } from "../plugins";
import { gitHubSetupOrigin } from "./github-setup-origin";
import type { InstallationRepositoryCache } from "./github-installation-cache";
import { dashboardUrl } from "../dashboard-links";

const START = routes.save.path;
const CALLBACK = GITHUB_APP_CALLBACK;
const KIND = "repository-setup";
type Pending = {
  state_hash: string;
  secret_id: string;
  expected_generation: number;
  intent: string;
  expires_at: number;
  status: string;
};
type Secret = {
  app: ActiveGitHubApp;
  verifier: string;
  user?: { id: number; login: string; token: string };
};

export type SetupHost = Pick<CodeHostPlugin, "label"> & { repositorySetup: HostRepositorySetup };

/* Why: An admin signs in at the host once, so that Paws offers only repositories that this person can read. */
export type HostUserSignIn = Readonly<{
  authorizationUrl(input: {
    clientId: string;
    redirectUri: string;
    state: string;
    verifier: string;
  }): string;
  user(input: {
    app: ActiveGitHubApp;
    code: string;
    verifier: string;
    redirectUri: string;
    signal: AbortSignal;
  }): Promise<{ login: string; id: number; token: string }>;
}>;

export function createRepositorySetup(options: {
  store: Db;
  home: string;
  origin: string;
  mode?: WorkspaceMode;
  host: SetupHost;
  vmProviders: (workspaceId: string) => Promise<string[]>;
  policyHost?: (connection: HostConnection) => CodeHost;
  signIn: HostUserSignIn;
  /* Invariant: The dashboard page where the sign-in started. */
  page: string;
  teams: (
    request: Request,
    signal: AbortSignal,
  ) => Promise<{ id: string; name: string; key: string }[]>;
  now?: () => number;
  cache?: GitHubStatusCache;
  installations: InstallationRepositoryCache;
}) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const { label, repositorySetup: host } = options.host;
  const refusal = (
    reason: ConstructorParameters<typeof SetupRefusedError>[0],
    repository: string,
  ) => new SetupRefusedError(reason, repository, { label, app: host.text.app });
  const activation = createWorkspaceGitHubActivation(store, options.home);
  const origin = gitHubSetupOrigin(options.origin, options.mode);
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (url.pathname !== START && url.pathname !== CALLBACK) return null;
    const contract = Object.values(routes).find(
      ({ path, method }) => path === url.pathname && method === request.method,
    );
    function reply(body: unknown, status = 200) {
      const response = contract
        ? send(contract, status, body)
        : Response.json(body, { status, headers: { "cache-control": "no-store" } });
      response.headers.set("referrer-policy", "no-referrer");
      return response;
    }
    const state = url.searchParams.get("state");
    if (
      url.pathname === CALLBACK &&
      (!state ||
        state.length > 128 ||
        !(await store.run((q) => githubOAuthStateExistsSteps(q, hash(state), KIND))))
    )
      return null;
    const access = await store.run((q) => requestWorkspaceSessionSteps(q, request, now()));
    const denied = () =>
      reply(
        {
          code: access?.principal.role === "admin" ? "reauth_required" : "admin_required",
          error:
            access?.principal.role === "admin"
              ? `Sign in again to set up ${label} repositories.`
              : `Ask a workspace admin to set up ${label} repositories.`,
        },
        403,
      );
    function* permittedSteps(q: Q) {
      const current = yield* holdWorkspaceSessionSteps(q, request, now());
      return (
        access &&
        current?.session.tokenHash === access.session.tokenHash &&
        current.principal.workspaceId === access.principal.workspaceId &&
        current.principal.role === "admin"
      );
    }
    const permitted = () => store.run(permittedSteps);
    const selected = url.searchParams.get("workspaceId") ?? request.headers.get("x-paws-workspace");
    if (
      url.origin !== origin ||
      (request.headers.has("host") && request.headers.get("host") !== url.host) ||
      !(await permitted()) ||
      (selected !== null && selected !== access!.principal.workspaceId)
    )
      return denied();
    if (request.method !== "GET") options.cache?.clear(access!.principal.workspaceId);
    if (
      (url.pathname === CALLBACK && request.method !== "GET") ||
      (url.pathname === START && !["GET", "POST", "PUT", "PATCH"].includes(request.method))
    )
      return reply({ error: "Method not allowed" }, 405);
    if (
      !["GET"].includes(request.method) &&
      (request.headers.get("origin") !== origin || !validWorkspaceCsrf(request, access!.session))
    )
      return denied();
    const workspaceId = access!.principal.workspaceId;
    const userId = access!.principal.userId;
    const sessionHash = access!.session.tokenHash;
    function* scopeSteps(q: Q) {
      return JSON.stringify(yield* listWorkspaceRepositoriesSteps(q, workspaceId));
    }
    const scope = () => store.run(scopeSteps);
    const listed = () => store.run((q) => listWorkspaceRepositoriesSteps(q, workspaceId));
    const requester = { workspaceId, userId, sessionHash };
    function* generationSteps(q: Q) {
      return (yield* githubConnectionSteps(q, workspaceId))?.generation ?? 0;
    }
    const generation = () => store.run(generationSteps);
    const find = () => store.run((q) => latestCompleteGithubOAuthSteps(q, requester, KIND, now()));
    function* unchangedSteps(q: Q, pending: Pending, secret: Secret) {
      const row = yield* latestCompleteGithubOAuthSteps(q, requester, KIND, now());
      return Boolean(
        (yield* permittedSteps(q)) &&
        row?.state_hash === pending.state_hash &&
        row.secret_id === pending.secret_id &&
        row.expected_generation === pending.expected_generation &&
        row.intent === pending.intent &&
        pending.expires_at > now() &&
        (yield* generationSteps(q)) === pending.expected_generation &&
        JSON.parse(pending.intent).scope === (yield* scopeSteps(q)) &&
        JSON.stringify(activation.template()) === JSON.stringify(secret.app),
      );
    }
    const unchanged = (pending: Pending, secret: Secret) =>
      store.run((q) => unchangedSteps(q, pending, secret));
    function chosen(
      body: Record<string, unknown>,
      available: readonly { repository: string }[],
      teams: readonly { id: string }[],
    ) {
      if (
        Object.keys(body).some((key) => !Object.hasOwn(routes.save.request.shape, key)) ||
        !Array.isArray(body.mappings) ||
        body.mappings.length > 100
      )
        return reply({ error: "Choose repositories for this workspace." }, 400);
      const mappings: { repository: string; teamId: string }[] = [];
      const seen = new Set<string>();
      for (const mapping of body.mappings) {
        const parsed = routes.save.request.shape.mappings.element.safeParse(mapping);
        if (!parsed.success || !teams.some((team) => team.id === parsed.data.teamId))
          return reply({ error: "Choose an available repository for this workspace." }, 400);
        const entry = parsed.data;
        if (!available.some((repo) => repo.repository === entry.repository))
          return reply({ error: refusal("installation", entry.repository).message }, 409);
        const key = `${entry.repository}:${entry.teamId}`;
        if (seen.has(key)) return reply({ error: "Choose each repository only once." }, 400);
        seen.add(key);
        mappings.push({ repository: entry.repository, teamId: entry.teamId });
      }
      return mappings;
    }
    async function activate(input: {
      app: ActiveGitHubApp;
      installationId: string;
      mappings: { repository: string; teamId: string }[];
      expectedGeneration: number;
      subject: string;
      stillSteps: (q: Q) => Steps<boolean | null | undefined>;
      afterSteps?: (q: Q) => Steps<void>;
      user?: { login: string; id: number; token: string };
    }) {
      const { mappings, installationId } = input;
      const repositories = [...new Set(mappings.map((entry) => entry.repository))].sort();
      const refused = await host.verify(
        { ...input.app, installationId },
        repositories,
        input.user?.token ?? null,
        signal,
      );
      if (refused) throw refusal(refused.reason, refused.repository);
      const currentTeams = await options.teams(request, signal);
      if (mappings.some((entry) => !currentTeams.some((team) => team.id === entry.teamId)))
        return reply({ error: "Workspace access changed. Refresh and try again." }, 409);
      signal.throwIfAborted();
      const activeId = randomUUID();
      await activation.save(activeId, { ...input.app, installationId });
      let committed = false;
      try {
        const result = await store.transaction(function* (q) {
          if (!(yield* input.stillSteps(q))) return denied();
          yield* q.transaction((savepoint) =>
            replaceWorkspaceRepositoriesSteps(savepoint, {
              workspaceId,
              actorId: userId,
              repositories: mappings,
              now: now(),
            }),
          );
          yield* ensureGithubConnectionSteps(q, workspaceId);
          if (
            !(yield* advanceGithubConnectionSteps(q, {
              workspaceId,
              expectedGeneration: input.expectedGeneration,
              secretId: activeId,
              actorId: userId,
              installationId,
              repositories,
            }))
          )
            throw new Error("A newer connection is active. Refresh and try again.");
          if (input.afterSteps) yield* input.afterSteps(q);
          yield* auditWorkspaceAccessSteps(q, {
            workspaceId,
            userId,
            action: "github.connect.activated",
            subject: input.subject,
            now: now(),
          });
          return reply({ ok: true });
        });
        committed = result.status === 200;
        return result;
      } finally {
        if (!committed) await activation.remove(activeId);
      }
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
    try {
      for (const expired of await store.run((q) =>
        expiredGithubOAuthSteps(q, workspaceId, KIND, now()),
      )) {
        await activation.remove(expired.secret_id);
        await store.run((q) => deleteGithubOAuthSteps(q, expired.state_hash));
      }
      if (url.pathname === CALLBACK) {
        const code = url.searchParams.get("code");
        if (!state || !code || code.length > 4096 || url.searchParams.has("error"))
          return reply({ error: `${label} sign-in was not completed. Start again.` }, 400);
        const pending = await store.run((q) =>
          claimGithubOAuthSteps(q, hash(state), requester, now()),
        );
        if (!pending) return denied();
        const secret = activation.read<Secret>(pending.secret_id);
        let grantId: string | undefined;
        try {
          const user = await options.signIn.user({
            ...secret,
            code,
            redirectUri: origin + CALLBACK,
            signal,
          });
          await host.discover(secret.app, [], signal);
          if (
            !(await permitted()) ||
            pending.expires_at <= now() ||
            (await generation()) !== pending.expected_generation ||
            JSON.parse(pending.intent).scope !== (await scope()) ||
            JSON.stringify(activation.template()) !== JSON.stringify(secret.app)
          )
            return denied();
          grantId = randomUUID();
          await activation.save(grantId, { ...secret, user });
          const granted = grantId;
          if (!(await store.run((q) => completeGithubOAuthSteps(q, pending.state_hash, granted))))
            throw new Error("The setup changed. Start again.");
          grantId = undefined;
          return new Response(null, {
            status: 303,
            headers: {
              location: dashboardUrl(origin, options.page),
              "cache-control": "no-store",
            },
          });
        } finally {
          await activation.remove(pending.secret_id);
          if (grantId) await activation.remove(grantId);
          await store.run((q) => failGithubOAuthSteps(q, pending.state_hash, true));
        }
      }
      if (request.method === "POST") {
        try {
          await readBody(routes.connect, request, 16 * 1024);
        } catch (error) {
          if (error instanceof ContractBodyError && error.issues.length)
            return reply({ error: "Invalid sign-in request." }, 400);
          throw error;
        }
        const app = activation.template();
        const secret = newGitHubOAuthSecret();
        await activation.save(secret.id, { app, verifier: secret.verifier });
        try {
          await store.transaction(function* (q) {
            if (!(yield* permittedSteps(q)))
              throw new Error("Workspace access changed. Sign in again.");
            yield* insertGithubOAuthSteps(q, {
              ...requester,
              stateHash: hash(secret.state),
              secretId: secret.id,
              expectedGeneration: yield* generationSteps(q),
              intent: JSON.stringify({ kind: KIND, scope: yield* scopeSteps(q) }),
              expiresAt: now() + 600_000,
            });
          });
        } catch (error) {
          await activation.remove(secret.id);
          throw error;
        }
        return reply({
          authorizationUrl: options.signIn.authorizationUrl({
            clientId: app.clientId,
            redirectUri: origin + CALLBACK,
            state: secret.state,
            verifier: secret.verifier,
          }),
        });
      }
      const initialRepositories = await listed();
      const connected = initialRepositories.length
        ? await store.run((q) => githubConnectionSteps(q, workspaceId))
        : undefined;
      if (request.method === "PATCH") {
        const input = await readBody(routes.policy, request, 16 * 1024).catch(() => null);
        if (!input) return reply({ error: "Choose a project and review its policy." }, 400);
        if (!connected?.secret_id || !connected.installation_id || !options.policyHost)
          return denied();
        const repositories = initialRepositories.map((entry) => entry.repository);
        const projectHost = options.policyHost({
          id: workspaceId,
          workspaceId,
          account: null,
          repositories,
          generation: connected.generation,
          details: { installationId: connected.installation_id },
        });
        const current = async () =>
          !!(await permitted()) &&
          (await generation()) === connected.generation &&
          (await scope()) === JSON.stringify(initialRepositories);
        const response = await hostedPolicy(
          input,
          projectHost,
          await options.vmProviders(workspaceId),
          connected.generation,
          current,
          signal,
        );
        if (!response.preview) return reply({ error: response.error }, 409);
        return reply(response.preview);
      }
      if (connected?.secret_id && connected.installation_id) {
        const installationId = connected.installation_id;
        const template = activation.template();
        const app = { ...template, installationId };
        const listing = await options.installations.list({
          id: workspaceId,
          workspaceId,
          account: null,
          repositories: initialRepositories.map((entry) => entry.repository),
          generation: connected.generation,
          details: { installationId },
        });
        if (!listing) {
          if (!(await permitted())) return denied();
          const repositories = [...new Set(initialRepositories.map((entry) => entry.repository))];
          const discovered = await host.discover(template, repositories, signal);
          if (!(await permitted())) return denied();
          if (
            (await scope()) !== JSON.stringify(initialRepositories) ||
            JSON.stringify(activation.template()) !== JSON.stringify(template)
          )
            return reply({ error: "Workspace access changed. Refresh and try again." }, 409);
          return discovered.installed &&
            !discovered.withoutAccess.length &&
            discovered.installationId
            ? reply({ reconnect: { installationId: discovered.installationId } })
            : reply({ installationUrl: discovered.installationUrl });
        }
        const teams = await options.teams(request, signal);
        if (request.method === "GET")
          return reply({
            signedIn: true,
            cached: true,
            generation: connected.generation,
            installationId,
            repositories: listing.repositories,
            teams,
            mappings: await listed(),
            refreshedAt: listing.refreshedAt,
          });
        const body = await readWorkspaceJson(request);
        if (!record(body) || (body.installationId ?? installationId) !== installationId)
          return reply({ error: "Choose repositories for this workspace." }, 400);
        if (
          body.expectedGeneration !== undefined &&
          body.expectedGeneration !== connected.generation
        )
          return reply({ error: "Repository access changed. Refresh before saving." }, 409);
        const mappings = chosen(body, listing.repositories, teams);
        if (mappings instanceof Response) return mappings;
        return await activate({
          app,
          installationId,
          mappings,
          expectedGeneration: connected.generation,
          subject: `${app.appId}:${installationId}:paws-admin`,
          stillSteps: permittedSteps,
        });
      }
      const pending = await find();
      if (!pending)
        return request.method === "PUT"
          ? reply(
              {
                error: `Sign in with ${label} before saving repositories.`,
                code: "signin_required",
              },
              409,
            )
          : reply({ signedIn: false, mappings: await listed() });
      const secret = activation.read<Secret>(pending.secret_id);
      const user = secret.user;
      if (!user || !(await unchanged(pending, secret)))
        return reply(
          {
            error: `Workspace access changed. Sign in with ${label} again.`,
            code: "signin_required",
          },
          409,
        );
      const body = request.method === "PUT" ? await readWorkspaceJson(request) : null;
      const selection =
        request.method === "PUT" && record(body)
          ? body.installationId
          : url.searchParams.get("installationId");
      if (selection !== null && (typeof selection !== "string" || !/^[1-9][0-9]*$/.test(selection)))
        return reply({ error: `Choose a ${label} account.` }, 400);
      const [choices, teams] = await Promise.all([
        host.choices(secret.app, user.token, selection as string | null, signal),
        options.teams(request, signal),
      ]);
      if (!(await unchanged(pending, secret))) return denied();
      if (request.method === "GET")
        return reply({
          signedIn: true,
          setupId: pending.state_hash,
          generation: pending.expected_generation,
          login: user.login,
          ...choices,
          teams,
          mappings: await listed(),
        });
      if (choices.missingPermissions.length)
        return reply(
          {
            code: "permissions_required",
            error: `Approve the required ${host.text.app} permissions before saving repository access.`,
          },
          409,
        );
      if (!record(body) || body.setupId !== pending.state_hash || !choices.installationId)
        return reply({ error: "Choose repositories for this workspace." }, 400);
      if (
        body.expectedGeneration !== undefined &&
        body.expectedGeneration !== pending.expected_generation
      )
        return reply({ error: "Repository access changed. Refresh before saving." }, 409);
      const mappings = chosen(body, choices.repositories, teams);
      if (mappings instanceof Response) return mappings;
      return await activate({
        app: secret.app,
        installationId: choices.installationId,
        mappings,
        user,
        expectedGeneration: pending.expected_generation,
        subject: `${secret.app.appId}:${choices.installationId}:${user.id}`,
        stillSteps: (q) => unchangedSteps(q, pending, secret),
        afterSteps: function* (q) {
          yield* updateGithubOAuthIntentSteps(
            q,
            pending.state_hash,
            pending.expected_generation + 1,
            JSON.stringify({ kind: KIND, scope: yield* scopeSteps(q) }),
          );
        },
      });
    } catch (caughtError1) {
      if (caughtError1 instanceof ContractResponseError) throw caughtError1;
      journalCaught(caughtError1, "repository-setup.createRepositorySetup.all", null);
      return reply(
        {
          error:
            caughtError1 instanceof SetupRefusedError
              ? caughtError1.message
              : `${label} setup could not be completed. Refresh or sign in with ${label} again.`,
        },
        409,
      );
    }
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
