import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  claimAgentAuthSteps,
  deviceAccountSteps,
  listAgentAuthSteps,
  listDeviceAgentAuthSteps,
  readAgentAuthSteps,
  writeAgentAuthSteps,
  bindToOwnerRunnersSteps,
  AgentAccountError,
  type Db,
} from "../db";
import {
  readAgentCredentialSteps,
  readSecretFile,
  removeSecret,
  saveSecret,
  secretFileExists,
  writeAgentCredentialSteps,
} from "../credentials";
import { createCodexProvider, type AuthProvider, type Device } from "./codex";
import { createCursorProvider, CursorSignInFailed } from "./cursor";
import { createGrokProvider } from "./grok";
import { createOpencodeProvider } from "./opencode";
export { createCodexProvider } from "./codex";
export { createCursorProvider } from "./cursor";
export { createGrokProvider } from "./grok";
export { createOpencodeProvider } from "./opencode";
export type { AuthProvider, Device, Tokens } from "./codex";
export type { OpencodeTokens } from "./opencode";
type Provider = AuthProvider<{ expiresAt: number }>;
type Agent = "codex" | "grok" | "opencode";
export type GrokLogin = "xai" | "cursor";
type State = {
  state: "pending" | "signed-in" | "denied" | "expired";
  device?: Omit<Device, "deviceId"> & { deviceId?: string };
  nextPoll: number;
  expiresAt?: number;
  failures: number;
  retryAt: number;
  lock?: string;
  lockUntil?: number;
  health?: "ok" | "auth-expired";
  version?: number;
  login?: GrokLogin;
};
export function createAgentAuth(options: {
  store: Db;
  secretsDir: string;
  providers?: Partial<Record<Agent | "cursor", Provider>>;
  now?: () => number;
}) {
  const { store, secretsDir } = options;
  const now = options.now ?? Date.now;
  const providers: Record<Agent | "cursor", Provider> = {
    codex: createCodexProvider(),
    grok: createGrokProvider(),
    opencode: createOpencodeProvider(),
    cursor: createCursorProvider(),
    ...options.providers,
  };
  const pick = (agent: Agent, login?: GrokLogin) =>
    providers[agent === "grok" && login === "cursor" ? "cursor" : agent];
  const secretPath = (id: string) => join(secretsDir, "agent-auth-device-" + id);
  async function forget(id: string) {
    if (secretFileExists(secretPath(id))) await removeSecret(secretPath(id));
  }
  async function sweep(row: { id: string; value: string }) {
    const state = JSON.parse(row.value) as State;
    const { deviceId, ...device } = state.device ?? {};
    if (deviceId) {
      await saveSecret(secretPath(row.id), deviceId);
      const value = JSON.stringify({ ...state, device });
      await store.transaction((q) => claimAgentAuthSteps(q, "device:" + row.id, row.value, value));
    }
    if (state.state !== "pending" || (state.device?.expiresAt ?? 0) <= now()) await forget(row.id);
  }
  async function claim(id: string, raw: string, state: State) {
    if ((state.lockUntil ?? 0) > now()) return null;
    const value = JSON.stringify({ ...state, lock: randomUUID(), lockUntil: now() + 120_000 });
    return (await store.transaction((q) => claimAgentAuthSteps(q, id, raw, value))) ? value : null;
  }
  async function save(
    provider: Provider,
    id: string,
    locked: string,
    state: State,
    tokens?: { expiresAt: number },
    deviceSession = false,
  ) {
    delete state.lock;
    delete state.lockUntil;
    return await store.transaction(function* (q) {
      const previous = yield* readAgentCredentialSteps(q, secretsDir, id);
      if (tokens && state.version !== undefined && previous?.version !== state.version) {
        state.state = previous?.blob ? "signed-in" : "expired";
        state.version = previous?.version;
        state.health = "auth-expired";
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
          blob: JSON.stringify(provider.credentialFiles(tokens)),
          now: now(),
          replaced: deviceSession,
        });
        if (result !== "written") throw new Error("Agent credential write conflicted");
        yield* bindToOwnerRunnersSteps(q, id, now());
      }
      return state.state;
    });
  }
  async function refresh(row: { id: string; agent: Agent; value: string }, force: boolean) {
    const state = JSON.parse(row.value) as State;
    const provider = pick(row.agent, state.login);
    if (
      state.state !== "signed-in" ||
      (!force && (state.expiresAt ?? Infinity) > now() + 600_000) ||
      state.retryAt > now()
    )
      return false;
    const locked = await claim(row.id, row.value, state);
    if (!locked) return false;
    try {
      const credential = await store.run((q) => readAgentCredentialSteps(q, secretsDir, row.id));
      if (!credential?.blob)
        return await save(provider, row.id, locked, { ...state, state: "expired" });
      state.version = credential.version;
      const tokens = await provider.refresh({
        ...provider.storedTokens(JSON.parse(credential.blob)),
        expiresAt: state.expiresAt!,
      });
      return await save(
        provider,
        row.id,
        locked,
        { ...state, expiresAt: tokens.expiresAt, failures: 0, retryAt: 0, health: "ok" },
        tokens,
      );
    } catch {
      const failures = state.failures + 1;
      await save(provider, row.id, locked, {
        ...state,
        health: "auth-expired",
        failures,
        retryAt: now() + Math.min(60_000 * 2 ** Math.min(failures - 1, 10), 3_600_000),
      });
      return false;
    }
  }
  return {
    async device(workspaceId: string, id: string, start: boolean, login?: GrokLogin) {
      const agent = await store.run((q) => deviceAccountSteps(q, workspaceId, id));
      if (login && agent !== "grok")
        throw new AgentAccountError("invalid", "Only Grok accounts choose a login");
      if (start) {
        const provider = pick(agent, login);
        const { deviceId, ...device } = await provider.startDevice();
        await saveSecret(secretPath(id), deviceId);
        const state: State = {
          state: "pending",
          device,
          nextPoll: now() + device.interval * 1000,
          failures: 0,
          retryAt: 0,
          ...(agent === "grok" ? { login: login ?? "xai" } : {}),
        };
        await store.transaction((q) =>
          writeAgentAuthSteps(q, "device:" + id, JSON.stringify(state)),
        );
        return device;
      }
      const raw = await store.run((q) => readAgentAuthSteps(q, "device:" + id));
      if (!raw) return { state: "expired" };
      const state = JSON.parse(raw) as State;
      const provider = pick(agent, state.login);
      if (state.state !== "pending") return { state: state.state };
      if (state.nextPoll > now()) return { state: "pending" };
      const locked = await claim("device:" + id, raw, state);
      if (!locked) return { state: "pending" };
      const { deviceId: legacy, ...stored } = state.device!;
      if (legacy) await saveSecret(secretPath(id), legacy);
      const deviceId = readSecretFile(secretPath(id), false);
      if (!deviceId) {
        const { device: _, ...rest } = state;
        const saved = await save(
          provider,
          id,
          locked,
          { ...rest, state: "expired" },
          undefined,
          true,
        );
        return { state: saved || "pending" };
      }
      try {
        const result = await provider.pollDevice({ ...stored, deviceId });
        const device = {
          ...stored,
          interval: ("interval" in result && result.interval) || stored.interval,
        };
        const next: State = {
          ...state,
          device,
          state: result.state,
          nextPoll: now() + device.interval * 1000,
        };
        if (result.state !== "pending") delete next.device;
        if (result.state === "signed-in") {
          next.expiresAt = result.tokens.expiresAt;
          next.health = "ok";
        }
        const saved = await save(
          provider,
          id,
          locked,
          next,
          result.state === "signed-in" ? result.tokens : undefined,
          true,
        );
        if (saved && saved !== "pending") await forget(id);
        return { state: saved || "pending" };
      } catch (error) {
        const failed = error instanceof CursorSignInFailed;
        const { device: _, ...rest } = state;
        await save(
          provider,
          id,
          locked,
          failed
            ? { ...rest, state: "denied" }
            : { ...state, device: stored, nextPoll: now() + stored.interval * 1000 },
          undefined,
          true,
        );
        if (failed) {
          await forget(id);
          return { state: "failed", message: error.message };
        }
        throw new Error("Device sign-in is unavailable", { cause: error });
      }
    },
    async refresh(id: string) {
      const row = (await store.run(listAgentAuthSteps)).find((entry) => entry.id === id);
      return row ? (await refresh(row, true)) === "signed-in" : false;
    },
    async tick() {
      for (const row of await store.run(listDeviceAgentAuthSteps)) await sweep(row);
      for (const row of await store.run(listAgentAuthSteps)) await refresh(row, false);
    },
  };
}
export { createAccountUsage } from "./account-usage";
export { createUsageReader } from "./usage";
export { API_KEY_PROVIDER, checkApiKey, fakeApiKeyProvider } from "./api-key";

export async function checkClaudeToken(
  token: string,
  request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
) {
  const response = await request("https://api.anthropic.com/v1/models", {
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-version": "2023-06-01",
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401) return false;
  if (response.ok) return true;
  throw new Error(`Claude token check failed with status ${response.status}`);
}
