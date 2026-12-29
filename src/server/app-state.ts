import { send, type RouteContract } from "../http-contract";
import { jsonResponse } from "../webhook-body";
import { openSecret, sealSecret } from "../credentials";
import { deleteSettingSteps, readSettingForUpdateSteps, updateSetting, type Db } from "../db";
import type { JsonValue } from "../plugins";

export function appState(
  store: Db,
  secrets: string | undefined,
  stateKey: string,
  member: () => Promise<boolean>,
) {
  return {
    async put(value: JsonValue) {
      const text = JSON.stringify({ expires: Date.now() + 600000, value });
      if (!secrets || Buffer.byteLength(text) > 4096 || !(await member()))
        throw new Error("State refused");
      const sealed = sealSecret(secrets, stateKey, text);
      await updateSetting(store, stateKey, () => sealed);
    },
    async take() {
      if (!secrets || !(await member())) return null;
      return store.transaction(function* (q) {
        const sealed = yield* readSettingForUpdateSteps(q, stateKey);
        if (!sealed) return null;
        yield* deleteSettingSteps(q, stateKey);
        const saved = JSON.parse(openSecret(secrets, stateKey, sealed)) as {
          expires: number;
          value: JsonValue;
        };
        return saved.expires > Date.now() ? saved.value : null;
      });
    },
  };
}

export async function appResponse(
  signal: AbortSignal,
  response: Promise<Response>,
  contract?: RouteContract,
) {
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(new Error("App request ended"));
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    // Security: Never forward plugin cookies, redirects or active content under the Paws origin.
    return await Promise.race([
      stopped.promise,
      response.then(async (r) => {
        const body = await r.json();
        return contract ? send(contract, r.status, body) : jsonResponse(body, r.status);
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
