import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AgentTurnInput, AgentTurnStart } from "../../../src/plugins/api";

function hookOptions({ stop, route }: AgentTurnInput) {
  if (!stop) return undefined;
  const { bunPath, scriptPath } = stop;
  return {
    settings: {
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: "command",
                command: route ? "/usr/bin/env" : bunPath,
                args: route
                  ? ["-u", "ANTHROPIC_AUTH_TOKEN", bunPath, "--no-env-file", scriptPath]
                  : [scriptPath],
                timeout: stop.timeout,
              },
            ],
          },
        ],
      },
    },
    env: { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: String(stop.blocks) },
  };
}

export async function startClaudeTurn(input: AgentTurnInput): Promise<AgentTurnStart> {
  const options = hookOptions(input);
  const env: Record<string, string> = {};
  if (input.route) {
    env.CLAUDE_CONFIG_DIR = join(input.runDirectory, "claude-home");
    await mkdir(env.CLAUDE_CONFIG_DIR, { mode: 0o700 });
  }
  return {
    env,
    sessionMeta: {
      claudeCode: {
        options: {
          ...options,
          ...(input.route
            ? { settingSources: [] }
            : options && { settingSources: ["user", "project"] }),
          settings: { ...options?.settings, attribution: { commit: "", pr: "" } },
        },
      },
    },
  };
}
