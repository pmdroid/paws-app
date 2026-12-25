import type { EnvSource } from "../config";
import { closeCredentialRefreshSteps } from "../credentials";
import {
  issueSourceInstallSteps,
  issueSourceInstallsSteps,
  issueSourceValueSteps,
  linearWorkspaceForOrganizationSteps,
  setIssueSourceValueSteps,
  spendIssueSourceBudgetSteps,
  type Db,
  type Steps,
} from "../db";
import { installState, type IssueSourceSecrets } from "../issue-sources";
import {
  createLinearClient,
  createLinearInstallAuth,
  LINEAR_INSTALL_STATE,
  linearClientSettings,
  linearNeedsReconnect,
  readLinearInstallation,
  readStoredToken,
  readStoredTokenSteps,
  type FetchLike,
  type LinearAuth,
  type LinearClientRead,
} from "../linear";

export type LinearAdoption =
  | { kind: "none" | "moved" | "done" | "busy" }
  | { kind: "mismatch"; organizationId: string }
  | { kind: "failed"; reason: string };

export type LinearAdoptionInput = {
  db: Db;
  secretsDir: string;
  secrets: IssueSourceSecrets;
  env: EnvSource;
  client?: LinearClientRead;
  fetch?: FetchLike;
  now: () => number;
};

/* Invariant: The plugin's own refresh lock, so the move and an install refresh never overlap. */
const REFRESH_LOCK = { name: "token-refresh", limit: 1, windowMs: 30_000, cost: 1 } as const;
const UNMOVED_RECHECK_MS = 30_000;

// Why: The old Linear credential moves into the workspace's Linear install, so nobody reconnects once the old sign-in code goes. It runs after the token file import and the env bootstrap, so those tokens move too.
export async function adoptLinearCredential(
  input: LinearAdoptionInput & { old: LinearAuth; wait?: (ms: number) => Promise<void> },
): Promise<LinearAdoption> {
  const wait = input.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await adoptOnce(input);
      if (result.kind !== "busy") return result;
      await wait(1000 * (attempt + 1));
    }
    return { kind: "busy" };
  } catch (error) {
    return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}

// Why: Doctor names a credential that could not move, because the old sign-in code that still reads it goes in the next release.
export function linearAdoptionChecks(result: LinearAdoption | null) {
  const detail =
    result?.kind === "mismatch"
      ? `The saved Linear sign-in belongs to Linear organization ${result.organizationId}, which no connected Paws workspace uses, so it stays where it is.`
      : result?.kind === "failed"
        ? `The saved Linear sign-in could not move to the workspace's Linear install: ${result.reason}`
        : null;
  const fix = "Connect Linear again from the workspace that should use it, or restart Paws.";
  return detail === null ? [] : [{ name: "linear-token", ok: false, detail, fix }];
}

async function adoptOnce(
  input: LinearAdoptionInput & { old: LinearAuth },
): Promise<LinearAdoption> {
  const { db, secretsDir } = input;
  if ((await adoptedInstall(db)) !== null) return { kind: "done" };
  if ((await readStoredToken(db, secretsDir)) === null) return { kind: "none" };
  const accessToken = await input.old.ensureFresh();
  const token = await readStoredToken(db, secretsDir);
  if (token?.accessToken !== accessToken) return { kind: "busy" };
  const fresh = async () => accessToken;
  const fixed: LinearAuth = { hasToken: async () => true, ensureFresh: fresh, forceRefresh: fresh };
  const installation = await readLinearInstallation(
    createLinearClient({ auth: fixed, ...(input.fetch ? { fetch: input.fetch } : {}) }),
  );
  const moving = db.transaction(function* (q): Steps<LinearAdoption> {
    const mismatch = { kind: "mismatch", organizationId: installation.organizationId } as const;
    const workspaceId = yield* linearWorkspaceForOrganizationSteps(q, installation.organizationId);
    if (workspaceId === null) return mismatch;
    const install = yield* issueSourceInstallSteps(q, workspaceId, "linear");
    if (install === null || install.state !== "connected" || install.revokedAt !== null)
      return mismatch;
    const own = yield* issueSourceValueSteps(q, install.id, "value", LINEAR_INSTALL_STATE.ownToken);
    if (own?.value === true) return { kind: "done" };
    const at = input.now();
    if (!(yield* spendIssueSourceBudgetSteps(q, install.id, { ...REFRESH_LOCK, now: at })).ok)
      return { kind: "busy" };
    const current = yield* readStoredTokenSteps(q, secretsDir);
    if (current?.accessToken !== token.accessToken || current.refreshToken !== token.refreshToken)
      throw new Busy();
    // Security: Linear rotates the refresh token on use, so the old credential's refresh for this token ends here and only the install refreshes it from now on.
    if (
      current.refreshToken !== null &&
      !(yield* closeCredentialRefreshSteps(q, "linear", current.refreshToken))
    )
      throw new Busy();
    const { token: key, ownToken, installation: installed, adopted } = LINEAR_INSTALL_STATE;
    const text = JSON.stringify({ ...current, clientId: null });
    const sealed = input.secrets.seal(`issue-source:${install.id}:${key}`, text);
    yield* setIssueSourceValueSteps(q, install.id, "secret", key, sealed, at);
    for (const [name, value] of [
      [ownToken, true],
      [installed, installation],
      [adopted, at],
    ] as const)
      yield* setIssueSourceValueSteps(q, install.id, "value", name, value, at);
    // Invariant: The row stays locked until this commits, so the lock is handed back here and the install's first refresh does not wait out the window.
    yield* spendIssueSourceBudgetSteps(q, install.id, { ...REFRESH_LOCK, cost: -1, now: at });
    return { kind: "moved" };
  });
  return moving.catch((error: unknown) => {
    if (error instanceof Busy) return { kind: "busy" } as const;
    throw error;
  });
}

// Why: Thrown after the refresh lock is taken, so the transaction rolls back and the lock is free again.
class Busy extends Error {}

async function adoptedInstall(db: Db) {
  return db.run(function* (q) {
    for (const install of yield* issueSourceInstallsSteps(q, null, "linear")) {
      if (install.state !== "connected" || install.revokedAt !== null) continue;
      const mark = yield* issueSourceValueSteps(
        q,
        install.id,
        "value",
        LINEAR_INSTALL_STATE.adopted,
      );
      if (mark !== undefined) return install;
    }
    return null;
  });
}

/* Security: Once the old credential moved, every old reader uses the install's token and refresh lock, so no two stores spend a refresh token Linear rotates. */
export function linearCredentialAuth(
  input: LinearAdoptionInput & {
    isAuthorized?: () => Promise<boolean>;
    onReconnect?: (error: Error) => void;
  },
  old: LinearAuth,
): LinearAuth {
  let owner: LinearAuth | null = null;
  let checkedAt = Number.NEGATIVE_INFINITY;
  // Security: The install's auth knows neither a revoked app nor who asks for a reconnect, so the old readers keep both checks after the move.
  const guarded = async <T>(use: () => Promise<T>): Promise<T> => {
    if ((await input.isAuthorized?.()) === false)
      throw new Error("Linear app access was revoked. Reconnect Linear in Paws.");
    try {
      return await use();
    } catch (error) {
      if (error instanceof Error && linearNeedsReconnect(error)) input.onReconnect?.(error);
      throw error;
    }
  };
  const current = async (recheck = false): Promise<LinearAuth> => {
    if (owner !== null) return owner;
    if (!recheck && input.now() - checkedAt < UNMOVED_RECHECK_MS) return old;
    const install = await adoptedInstall(input.db);
    checkedAt = input.now();
    if (install === null) return old;
    const moved = createLinearInstallAuth({
      state: installState(input.db, install.id, { secrets: input.secrets, now: input.now }),
      now: input.now,
      client: () => linearClientSettings(install.config, input.env, input.client),
      ...(input.fetch ? { fetch: input.fetch } : {}),
    });
    owner = {
      hasToken: () => moved.hasToken(),
      assertAuthorized: () => guarded(async () => moved.assertAuthorized?.()),
      ensureFresh: () => guarded(() => moved.ensureFresh()),
      forceRefresh: () => guarded(() => moved.forceRefresh()),
    };
    return owner;
  };
  // Why: Another process may move the credential between two checks, which closes the old refresh, so a failed old call looks again before it gives up.
  const call = async <T>(use: (auth: LinearAuth) => Promise<T>): Promise<T> => {
    const auth = await current();
    try {
      return await use(auth);
    } catch (error) {
      if (auth !== old) throw error;
      const moved = await current(true);
      if (moved === old) throw error;
      return use(moved);
    }
  };
  return {
    hasToken: () => call((auth) => auth.hasToken()),
    assertAuthorized: () => call(async (auth) => auth.assertAuthorized?.()),
    ensureFresh: () => call((auth) => auth.ensureFresh()),
    forceRefresh: () => call((auth) => auth.forceRefresh()),
  };
}
