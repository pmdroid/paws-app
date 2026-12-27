import { journalCaught, journalRejection } from "../journal";
import { MEMBERSHIP_BACKSTOP_MS, storedLinearWorkspace, type Db } from "../db";
import type { IssueSourceMembers } from "../plugins";
import { createWorkspaceAccess, type WorkspaceAccessOptions, type WorkspaceClient } from "./access";

export async function createWorkspaceAccessFromLinear(options: {
  store: Db;
  pluginsEnabled?: () => boolean;
  linearMissing?: boolean;
  publicUrl: string;
  clientId: string | (() => Promise<string>);
  /* Invariant: Absent when people sign in with GitHub and Paws runs without Linear. */
  memberships?: IssueSourceMembers;
  signIn?: WorkspaceAccessOptions["signIn"];
  /* Invariant: Without Linear, the setup link that lets the first person create the workspace. */
  setup?: { token: () => Promise<string | null>; forget: () => Promise<void>; name?: string };
  githubAttributionClient?: { clientId: string; clientSecret: string };
  secretsDir?: string;
  interruptItem?: (itemId: string) => Promise<void>;
  onMemberRevoked?: () => Promise<void>;
  verifyTeam?: (id: string, signal: AbortSignal) => Promise<boolean>;
  readTeams?: (signal: AbortSignal) => Promise<{ id: string; name: string; key: string }[]>;
  onLinearSignIn?: WorkspaceAccessOptions["onLinearSignIn"];
  signal?: AbortSignal;
}) {
  const timeout = AbortSignal.timeout(10_000);
  const installedOrganization =
    options.memberships === undefined
      ? null
      : await options.memberships.installation(
          options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
        );
  return createWorkspaceAccess({ ...options, installedOrganization });
}

const ACCESS_RETRY_BASE_MS = 2_000;
const ACCESS_RETRY_CAP_MS = 60_000;

export function startWorkspaceAccess(
  options: Parameters<typeof createWorkspaceAccessFromLinear>[0] & {
    refreshIntervalMs?: number | null;
    accessRetryBaseMs?: number;
    retryable?: (error: unknown) => boolean;
    /* Invariant: The Linear organization this Paws is set up for, when its settings name one. */
    organizationId?: string | null;
    onError: () => void;
  },
) {
  let stopping = false;
  const stopped = new AbortController();
  /* Invariant: A slow or failing Linear read at startup must not lock anyone out. A workspace
   * that Paws already stored opens at once, so people signed in stay signed in and an admin link
   * works. Before there is one, the server answers 503 until access resolves: a retryable failure
   * retries with backoff until it succeeds or Paws stops, and any other failure, such as a missing
   * app installation, rejects.
   */
  async function resolveAccess() {
    for (let attempt = 1; ; attempt++) {
      try {
        return await createWorkspaceAccessFromLinear({ ...options, signal: stopped.signal });
      } catch (error) {
        if (stopping) throw new Error("Workspace access is stopping.", { cause: error });
        const retry = options.retryable?.(error) ?? false;
        const stored = await storedLinearWorkspace(options.store, options.organizationId);
        if (stored !== null) {
          journalCaught(error, "workspace/runtime.startWorkspaceAccess.stored", null, "continuing");
          return createWorkspaceAccess({ ...options, installedOrganization: stored });
        }
        if (!retry) throw error;
        journalCaught(error, "workspace/runtime.startWorkspaceAccess.retry", null, "retrying");
        const delay = Math.min(
          ACCESS_RETRY_CAP_MS,
          (options.accessRetryBaseMs ?? ACCESS_RETRY_BASE_MS) * 2 ** Math.min(20, attempt - 1),
        );
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, delay);
          function done() {
            clearTimeout(timer);
            stopped.signal.removeEventListener("abort", done);
            resolve();
          }
          stopped.signal.addEventListener("abort", done, { once: true });
        });
        if (stopping) throw new Error("Workspace access is stopping.", { cause: error });
      }
    }
  }
  const original = resolveAccess();
  function accepting<T>(run: () => Promise<T>): Promise<T> {
    if (stopping) return Promise.reject(new Error("Workspace access is stopping."));
    return run();
  }
  const access = original.then((value) => ({
    ...value,
    authenticate: (request: Request) => accepting(() => value.authenticate(request)),
    repositoryTeams: (request: Request, signal: AbortSignal) =>
      accepting(() => value.repositoryTeams(request, signal)),
    handle: (request: Request, client?: WorkspaceClient) =>
      accepting(() => value.handle(request, client)),
    refreshMemberships: () => accepting(() => value.refreshMemberships()),
  }));
  void access.catch(
    journalRejection("workspace/runtime.startWorkspaceAccess.access", options.onError, null),
  );
  let pending: Promise<void> | undefined;
  let requested = 0;
  function refresh(): Promise<void> {
    if (stopping) return Promise.resolve();
    requested++;
    if (pending !== undefined) return pending;
    const operation: Promise<void> = access
      .then(async (value) => {
        try {
          for (;;) {
            const generation = requested;
            try {
              await (stopping
                ? original.then((active) => active.refreshMemberships())
                : value.refreshMemberships());
            } catch (error) {
              if (generation === requested) throw error;
              journalCaught(error, "runtime.refresh.then", null);
            }
            if (generation === requested) return;
          }
        } finally {
          if (pending === operation) pending = undefined;
        }
      })
      .finally(() => {
        if (pending === operation) pending = undefined;
      });
    pending = operation;
    return operation;
  }

  const backstopMs =
    options.refreshIntervalMs === undefined ? MEMBERSHIP_BACKSTOP_MS : options.refreshIntervalMs;
  const timer =
    backstopMs === null
      ? undefined
      : setInterval(() => {
          if (pending === undefined)
            void refresh().catch(
              journalRejection(
                "workspace/runtime.startWorkspaceAccess.refresh",
                options.onError,
                null,
              ),
            );
        }, backstopMs);
  timer?.unref();
  return {
    access,
    refresh,
    async stop() {
      stopping = true;
      stopped.abort();
      clearInterval(timer);
      await Promise.allSettled([pending]);
      await access
        .then((value) => value.stop())
        .catch((caughtError1) => {
          journalCaught(caughtError1, "runtime.stop.then", null);
        });
    },
  };
}
