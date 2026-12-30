import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  isOwnAgent,
  type AgentCredential,
  type AgentDevicePrompt,
  type AgentWithSignIns,
} from "../plugins";
import { browserSignIns } from "./methods";
export { browserSignIns } from "./methods";
import { agentRegistry, type PluginAgents } from "./devices";
import {
  claimAgentAuthSteps,
  agentAccountSignInMethodSteps,
  deviceAccountSteps,
  listAgentAuthSteps,
  listDeviceAgentAuthSteps,
  readAgentAuthSteps,
  writeAgentAuthSteps,
  bindToOwnerRunnersSteps,
  noticeAccountSteps,
  signOutAgentAccountSteps,
  removeAgentAccountSteps,
  agentAccountHoldersSteps,
  auditWorkspaceAccessSteps,
  lockWorkspaceKeysSteps,
  unusedPersonalSignInsSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import {
  readAgentCredentialSteps,
  readSecretFile,
  removeSecret,
  saveSecret,
  secretFileExists,
  writeAgentCredentialSteps,
} from "../credentials";
import { journalCaught } from "../journal";
export { runnerSignIn, type PluginAgents } from "./devices";
export { expireSignInSteps } from "./stored-sign-ins";
export { guardedProvider, pluginCall, PluginSignInError } from "./plugin-calls";

export class BrowserSignInError extends Error {}
type State = {
  state: "pending" | "signed-in" | "denied" | "expired";
  device?: Omit<AgentDevicePrompt, "deviceId" | "intervalSeconds"> & { interval: number };
  nextPoll: number;
  expiresAt?: number;
  failures: number;
  retryAt: number;
  lock?: string;
  lockUntil?: number;
  health?: "ok" | "auth-expired";
  version?: number;
};
// Why: Not every provider says clearly that it refuses a sign-in. After a day without access, a person is asked to sign in again.
const OUTAGE_LIMIT_MS = 24 * 60 * 60_000;
export function createAgentAuth(options: {
  store: Db;
  secretsDir: string;
  providers: readonly AgentWithSignIns[];
  plugins?: PluginAgents;
  now?: () => number;
}) {
  const { store, secretsDir, providers } = options;
  const now = options.now ?? Date.now;
  const registry = agentRegistry(providers, options.plugins);
  async function browser(workspaceId: string, id: string) {
    const browsers = browserSignIns(providers);
    const { agent, acceptedAt } = await store.run((q) =>
      noticeAccountSteps(q, workspaceId, id, [...browsers.keys()]),
    );
    const method = browsers.get(agent);
    return !method || (method.notice && acceptedAt === null) ? null : method;
  }
  const secretPath = (id: string) => join(secretsDir, "agent-auth-device-" + id);
  const browserPath = (id: string) => join(secretsDir, "agent-auth-browser-" + id);
  const reconsentKey = (id: string) => "browser-reconsent:" + id;
  async function forget(id: string) {
    if (secretFileExists(secretPath(id))) await removeSecret(secretPath(id));
  }
  async function sweep(row: { id: string; value: string }) {
    const state = JSON.parse(row.value) as State;
    if (state.state !== "pending" || (state.device?.expiresAt ?? 0) <= now()) await forget(row.id);
  }
  async function claim(id: string, raw: string, state: State) {
    if ((state.lockUntil ?? 0) > now()) return null;
    const value = JSON.stringify({ ...state, lock: randomUUID(), lockUntil: now() + 120_000 });
    return (await store.transaction((q) => claimAgentAuthSteps(q, id, raw, value))) ? value : null;
  }
  async function save(
    id: string,
    locked: string,
    state: State,
    tokens?: AgentCredential,
    deviceSession = false,
    signInMethod?: string,
  ) {
    delete state.lock;
    delete state.lockUntil;
    return await store.transaction(function* (q) {
      // Invariant: Usage and browser sign-ins also lock the credential before the auth setting.
      const previous = yield* readAgentCredentialSteps(q, secretsDir, id, true);
      if (tokens && state.version !== undefined && previous?.version !== state.version) {
        // Invariant: A late refresh must never flag a newer credential as expired.
        state.state = "expired";
        tokens = undefined;
      }
      if (tokens) state.version = (previous?.version ?? 0) + 1;
      const key = deviceSession ? "device:" + id : id;
      const claimed = yield* claimAgentAuthSteps(q, key, locked, JSON.stringify(state));
      if (!claimed) return false;
      if (tokens) {
        if (deviceSession) yield* writeAgentAuthSteps(q, id, JSON.stringify(state));
        const result = yield* writeAgentCredentialSteps(q, secretsDir, {
          accountId: id,
          runnerId: null,
          version: state.version!,
          blob: JSON.stringify(tokens.files),
          now: now(),
          replaced: deviceSession,
          signInMethod,
          auth: "subscription",
        });
        if (result !== "written") throw new Error("Agent credential write conflicted");
        yield* bindToOwnerRunnersSteps(q, id, now());
      }
      return state.state;
    });
  }
  async function refresh(
    row: { id: string; agent: string; value: string; signInMethod: string | null },
    force: boolean,
  ) {
    const state = JSON.parse(row.value) as State;
    if (
      state.state !== "signed-in" ||
      (!force && (state.expiresAt ?? Infinity) > now() + 600_000) ||
      state.retryAt > now()
    )
      return false;
    let method: ReturnType<typeof registry.renewal>;
    try {
      method = registry.renewal(row.agent, row.signInMethod);
    } catch {
      // Why: A missing provider or method cannot tell us that the sign-in expired.
      return false;
    }
    const locked = await claim(row.id, row.value, state);
    if (!locked) return false;
    const failed = async (refused: boolean) => {
      const ended = now() - (state.expiresAt ?? Infinity) > OUTAGE_LIMIT_MS;
      const health = refused || ended ? "auth-expired" : state.health;
      const failures = state.failures + 1;
      const retryAt = now() + Math.min(60_000 * 2 ** Math.min(failures - 1, 10), 3_600_000);
      await save(row.id, locked, { ...state, health, failures, retryAt });
      return false;
    };
    try {
      const credential = await store.transaction(function* (q) {
        const current = yield* readAgentCredentialSteps(q, secretsDir, row.id, true);
        if ((yield* agentAccountSignInMethodSteps(q, row.id)) === row.signInMethod) return current;
        yield* claimAgentAuthSteps(q, row.id, locked, row.value);
        return undefined;
      });
      if (credential === undefined) return false;
      if (!credential?.blob) return await save(row.id, locked, { ...state, state: "expired" });
      state.version = credential.version;
      const files = JSON.parse(credential.blob);
      const expiresAt = state.expiresAt!;
      const tokens = await method.refresh({ files, expiresAt });
      if ("state" in tokens) return await failed(true);
      return await save(
        row.id,
        locked,
        { ...state, expiresAt: tokens.expiresAt, failures: 0, retryAt: 0, health: "ok" },
        tokens,
        false,
        method.id,
      );
    } catch {
      // Why: An outage of the provider says nothing about the sign-in. The next try can still renew it.
      return await failed(false);
    }
  }
  async function signOut(
    workspaceId: string,
    id: string,
    remove = false,
    allowed?: (q: Q) => Steps<boolean>,
  ): Promise<unknown> {
    const signIn = await store.transaction(function* (q) {
      if (allowed && !(yield* allowed(q))) return null;
      const stored = yield* readAgentCredentialSteps(q, secretsDir, id, true);
      const methodId = yield* agentAccountSignInMethodSteps(q, id);
      const input = { workspaceId, accountId: id, now: now() };
      if (remove) yield* removeAgentAccountSteps(q, input);
      else yield* signOutAgentAccountSteps(q, input);
      return { current: stored, methodId };
    });
    if (!signIn?.current?.blob || !signIn.methodId) return null;
    const { current, methodId } = signIn;
    try {
      const method = registry.resolve(current.agent).signIns.find((m) => m.id === methodId);
      if (method && "revoke" in method && method.revoke)
        await method.revoke({ files: JSON.parse(current.blob!), expiresAt: 0 });
      return null;
    } catch (error) {
      return error;
    }
  }
  async function signOutUnusedPersonal(workspaceId?: string) {
    const unused = await store.run((q) =>
      unusedPersonalSignInsSteps(q, { ...(workspaceId ? { workspaceId } : {}), now: now() }),
    );
    for (const account of unused) {
      const failed = await signOut(account.workspaceId, account.id, false, function* (q) {
        yield* lockWorkspaceKeysSteps(q, account.workspaceId);
        const still = yield* unusedPersonalSignInsSteps(q, { accountId: account.id, now: now() });
        if (still.length === 0) return false;
        const holders = yield* agentAccountHoldersSteps(q, account.workspaceId);
        yield* auditWorkspaceAccessSteps(q, {
          workspaceId: account.workspaceId,
          userId: null,
          action: "agent-accounts.signed-out-for-workspace-pay",
          subject: holders.get(account.id) || "Account",
          now: now(),
        });
        return true;
      }).catch((error: unknown) => error);
      if (failed) journalCaught(failed, "agent-auth.sign-out-for-workspace-pay", null);
    }
  }
  return {
    async browserStart(workspaceId: string, id: string) {
      const method = await browser(workspaceId, id);
      if (!method) return null;
      const reconsent = await store.run((q) => readAgentAuthSteps(q, reconsentKey(id)));
      const { url, flow } = await method.start({ askConsentAgain: reconsent === "true" });
      await saveSecret(browserPath(id), JSON.stringify(flow));
      return { url };
    },
    async browserFinish(workspaceId: string, id: string, pasted: string) {
      const method = await browser(workspaceId, id);
      if (!method) return false;
      const raw = readSecretFile(browserPath(id));
      if (!raw) throw new BrowserSignInError("The sign-in expired. Start again.");
      let keep = false;
      let tokens: AgentCredential;
      try {
        const outcome = await method.finish(JSON.parse(raw), pasted);
        if (outcome.state === "refused") {
          keep = outcome.canRetry;
          throw new BrowserSignInError(outcome.message);
        }
        if (outcome.state === "ask-consent-again") {
          await store.transaction((q) => writeAgentAuthSteps(q, reconsentKey(id), "true"));
          throw new BrowserSignInError(outcome.message ?? "Sign in again.");
        }
        tokens = outcome.credential;
      } finally {
        if (!keep) await removeSecret(browserPath(id));
      }
      await store.transaction(function* (q) {
        const previous = yield* readAgentCredentialSteps(q, secretsDir, id, true);
        const version = (previous?.version ?? 0) + 1;
        const result = yield* writeAgentCredentialSteps(q, secretsDir, {
          accountId: id,
          runnerId: null,
          version,
          blob: JSON.stringify(tokens.files),
          signInMethod: method.id,
          now: now(),
          replaced: true,
          auth: "subscription",
        });
        if (result !== "written") throw new Error("Agent credential write conflicted");
        const state: State = {
          state: "signed-in",
          nextPoll: 0,
          expiresAt: tokens.expiresAt,
          failures: 0,
          retryAt: 0,
          health: "ok",
          version,
        };
        yield* writeAgentAuthSteps(q, id, JSON.stringify(state));
        yield* writeAgentAuthSteps(q, reconsentKey(id), "false");
        yield* bindToOwnerRunnersSteps(q, id, now());
      });
      return true;
    },
    signOut,
    signOutUnusedPersonal,
    async device(workspaceId: string, id: string, start: boolean) {
      const provider = registry.device(
        await store.run((q) => deviceAccountSteps(q, workspaceId, id)),
      );

      if (start) {
        const { deviceId, intervalSeconds, ...prompt } = await provider.start();
        const device = { ...prompt, interval: intervalSeconds };
        await saveSecret(secretPath(id), deviceId);
        const state: State = {
          state: "pending",
          device,
          nextPoll: now() + device.interval * 1000,
          failures: 0,
          retryAt: 0,
        };
        await store.transaction((q) =>
          writeAgentAuthSteps(q, "device:" + id, JSON.stringify(state)),
        );
        return device;
      }
      const raw = await store.run((q) => readAgentAuthSteps(q, "device:" + id));
      if (!raw) return { state: "expired" };
      const state = JSON.parse(raw) as State;
      if (state.state !== "pending") return { state: state.state };
      if (state.nextPoll > now()) return { state: "pending" };
      const locked = await claim("device:" + id, raw, state);
      if (!locked) return { state: "pending" };
      const stored = state.device!;
      const deviceId = readSecretFile(secretPath(id));
      if (!deviceId) {
        const { device: _, ...rest } = state;
        const saved = await save(id, locked, { ...rest, state: "expired" }, undefined, true);
        return { state: saved || "pending" };
      }
      try {
        const result = await provider.poll({
          ...stored,
          intervalSeconds: stored.interval,
          deviceId,
        });
        const device = {
          ...stored,
          interval: ("intervalSeconds" in result && result.intervalSeconds) || stored.interval,
        };
        const next: State = {
          ...state,
          device,
          state: result.state,
          nextPoll: now() + device.interval * 1000,
        };
        if (result.state !== "pending") delete next.device;
        if (result.state === "signed-in") {
          next.expiresAt = result.credential.expiresAt;
          next.health = "ok";
        }
        const saved = await save(
          id,
          locked,
          next,
          result.state === "signed-in" ? result.credential : undefined,
          true,
          provider.id,
        );
        if (saved && saved !== "pending") await forget(id);
        return { state: saved || "pending" };
      } catch {
        await save(
          id,
          locked,
          { ...state, device: stored, nextPoll: now() + stored.interval * 1000 },
          undefined,
          true,
        );
        throw new Error("Device sign-in is unavailable");
      }
    },
    async refresh(id: string) {
      const row = (await store.run(listAgentAuthSteps)).find((entry) => entry.id === id);
      return row ? (await refresh(row, true)) === "signed-in" : false;
    },
    /* Why: Many turns can ask at once, and a sign-in that Paws renewed a moment ago needs no second renewal. */
    async renew(id: string) {
      const row = (await store.run(listAgentAuthSteps)).find((entry) => entry.id === id);
      if (row) await refresh(row, false);
    },
    async tick() {
      for (const row of await store.run(listDeviceAgentAuthSteps)) await sweep(row);
      const rows = await store.run(listAgentAuthSteps);
      // Why: A plugin that hangs until its limit must not hold up the built-in agents.
      for (const row of rows.filter((entry) => isOwnAgent(entry.agent))) await refresh(row, false);
      await Promise.all(
        rows.filter((entry) => !isOwnAgent(entry.agent)).map((row) => refresh(row, false)),
      );
      await signOutUnusedPersonal();
    },
  };
}
export { createAccountUsage } from "./account-usage";
export { createSignInFacts } from "./sign-in-facts";
export { runnerAgentSignInRefusal, runnerAgentSignIns } from "./runner-sign-ins";
