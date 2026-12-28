import { z } from "zod";
import type { AgentCredential, AgentProvider, AgentSignIn } from "../plugins";

const CALL_MS = 30_000;
const Credential = z.object({
  files: z
    .array(z.object({ path: z.string().min(1).max(200), data: z.base64().max(262_144) }))
    .min(1)
    .max(4),
  expiresAt: z.number().finite().nonnegative(),
}) satisfies z.ZodType<AgentCredential, unknown>;
const Renewed = z.union([z.object({ state: z.literal("refused") }), Credential]);
const Prompt = z.object({
  deviceId: z.string().min(1).max(4096),
  userCode: z.string().min(1).max(100),
  verificationUri: z.url({ protocol: /^https$/ }).max(2048),
  intervalSeconds: z.number().min(1).max(60),
  expiresAt: z.number().finite(),
});
const DeviceResult = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("pending"),
    intervalSeconds: z.number().min(1).max(60).optional(),
  }),
  z.object({ state: z.enum(["denied", "expired"]) }),
  z.object({ state: z.literal("signed-in"), credential: Credential }),
]);

export class PluginSignInError extends Error {}

/* Security: A plugin's own error can contain a token, so it is never passed on or journaled. */
export async function pluginCall<T>(
  label: string,
  call: () => Promise<unknown>,
  shape: z.ZodType<T>,
  limitMs = CALL_MS,
): Promise<T> {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error("timed out")), limitMs);
  try {
    return shape.parse(await Promise.race([Promise.try(call), late.promise]));
  } catch {
    throw new PluginSignInError(`${label} could not be reached. Try again.`);
  } finally {
    clearTimeout(timer);
  }
}

/* Invariant: Every sign-in call of a plugin agent has a time limit and a checked answer. */
export function guardedProvider(provider: AgentProvider, limitMs?: number): AgentProvider {
  const { label } = provider;
  const run = <T>(call: () => Promise<unknown>, shape: z.ZodType<T>) =>
    pluginCall(label, call, shape, limitMs);
  const guard = (method: AgentSignIn): AgentSignIn => {
    if (method.kind === "api-key")
      return { ...method, check: (key) => run(() => method.check(key), z.boolean()) };
    if (method.kind === "token")
      return { ...method, check: (token) => run(() => method.check(token), Credential.nullable()) };
    const { revoke } = method;
    const renewal = {
      refresh: (credential: AgentCredential) => run(() => method.refresh(credential), Renewed),
      ...(revoke
        ? {
            revoke: (credential: AgentCredential) =>
              run(() => revoke.call(method, credential).then(() => undefined), z.undefined()),
          }
        : {}),
    };
    if (method.kind === "browser") return { ...method, ...renewal };
    return {
      ...method,
      ...renewal,
      start: () => run(() => method.start(), Prompt),
      poll: (prompt) => run(() => method.poll(prompt), DeviceResult),
    };
  };
  return { ...provider, signIns: provider.signIns.map(guard) };
}
