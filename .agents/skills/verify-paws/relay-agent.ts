import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountHomeEnv, runAgent, type RunAgentOptions } from "../../../src/acp";
import { model } from "./router";

export function relayImplementation(account: string, accountId: string) {
  const route = {
    accountId,
    agent: "claude",
    provider: "openrouter",
    protocol: "anthropic-messages",
    baseUrl: "https://openrouter.ai/api",
    model,
    revision: 1,
  } as const;
  return async (options: RunAgentOptions) => {
    assert(options.profile?.agent === "claude" && !options.route);
    const home = mkdtempSync(join(account, "proof-"));
    try {
      mkdirSync(join(home, ".paws"), { mode: 0o700 });
      writeFileSync(
        join(home, ".paws", "api-key.json"),
        JSON.stringify({
          kind: "api_key",
          agent: route.agent,
          provider: route.provider,
          key: "synthetic-proof-credential",
        }),
        { mode: 0o600, flag: "wx" },
      );
      return await runAgent({
        ...options,
        route,
        profile: { ...options.profile, model },
        env: { ...options.env, ...accountHomeEnv(home) },
        onEvent(event, origin) {
          if (event.type === "session_update" && event.update.sessionUpdate === "usage_update") {
            const { cost: _estimate, ...usage } = event.update;
            return options.onEvent?.({ ...event, update: usage }, origin);
          }
          return options.onEvent?.(event, origin);
        },
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };
}
