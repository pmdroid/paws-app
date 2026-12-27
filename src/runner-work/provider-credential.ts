import { z } from "zod";
import { API_KEY_FILE } from "../credentials";
import { readAgentAuthSteps, runnerAgentBindingsSteps, type Q } from "../db";
import { agentSignIn } from "../plugins";
import { PROVIDER_ACCESS_FILE, providerAccess, type RunnerCommand } from "../runner-protocol";
import { RunnerWorkFencedError } from "./failure";
import { runnerAccountRouteSteps } from "./admission";
import type { ProviderPilot } from "./provider";

const keyFile = z.tuple([
  z.strictObject({ path: z.literal(API_KEY_FILE), data: z.base64().max(262144) }),
]);
const signedIn = z.object({
  state: z.literal("signed-in"),
  version: z.number().int(),
  expiresAt: z.number().int(),
  lockUntil: z.number().optional(),
  health: z.string().optional(),
});

// Why: Runners refuse access that lasts over an hour. A pasted token lives longer, so Paws hands it out again before this ends. Half an hour leaves room for clocks that differ.
const TOKEN_ACCESS_MS = 30 * 60_000;

export function* providerCredentialSteps(
  q: Q,
  pilot: ProviderPilot,
  command: Extract<RunnerCommand, { type: "run" }>,
  stored: { version: number; blob: string },
  now: number,
) {
  const { account, provider, workspaceId, runnerId } = command;
  if (!account || !provider) throw new RunnerWorkFencedError();
  const { accountId, bindingId } = account;
  const { program: _program, settingsSnapshotId: _snapshot, ...identity } = provider;
  const { providerId: agent } = identity;
  const installed = pilot.forWorkspace(workspaceId)?.resolve(agent);
  const route = yield* runnerAccountRouteSteps(q, accountId);
  const bound = (yield* runnerAgentBindingsSteps(q, { workspaceId, runnerId, agent })).some(
    (row) => row.binding.id === bindingId && row.binding.accountId === accountId,
  );
  if (!installed || !bound || route?.agent !== agent || !route.auth)
    throw new RunnerWorkFencedError();
  const raw = yield* readAgentAuthSteps(q, accountId);
  try {
    const method = agentSignIn(installed, route.auth, route.method);
    const files = JSON.parse(stored.blob);
    const policy = { provider: identity, publicFields: {} };
    if (method.kind === "api-key") {
      const [file] = keyFile.parse(files);
      const view = [{ path: PROVIDER_ACCESS_FILE, data: file.data }];
      const access = providerAccess({ ...policy, auth: "api-key" }, view, now);
      return { access };
    }
    if (method.kind === "token") {
      const view = method.runnerFiles({ files, expiresAt: now + TOKEN_ACCESS_MS });
      const access = providerAccess({ ...policy, auth: "access-only" }, view, now);
      if (!("expiresAt" in access) || access.expiresAt > now + TOKEN_ACCESS_MS) throw new Error();
      return { access, reissue: true };
    }
    if (method.kind !== "device" && method.kind !== "browser") throw new Error();
    const state = signedIn.parse(JSON.parse(raw ?? "null"));
    if (state.version !== stored.version || state.health === "auth-expired") throw new Error();
    if ((state.lockUntil ?? 0) > now) return { wait: true };
    if (state.expiresAt <= now + 60_000) return { renew: true };
    const view = method.runnerFiles({ files, expiresAt: state.expiresAt });
    const access = providerAccess({ ...policy, auth: "access-only" }, view, now);
    if (!("expiresAt" in access) || access.expiresAt > state.expiresAt) throw new Error();
    return { access };
  } catch {
    // Security: A provider exception or validation message may contain the central secret.
    throw new RunnerWorkFencedError("Plugin agent credentials unavailable. Sign in again.");
  }
}
