import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runAgent } from "../src/acp";
import { attachOrchestrator, type OrchestratorOptions } from "../src/loop";

// Invariant: Reuse the scripted test responses, cancellation markers and prompt traces in end-to-end fixtures as the model double. Never use this outside those fixtures.
export function attachWithScriptedIntake(options: OrchestratorOptions) {
  return attachOrchestrator({
    ...options,
    intakeHelper: async ({ signal, prompt, sessionId, purpose, schema }) => {
      const itemId = crypto.randomUUID();
      const worktree = join(options.pawsRoot, "tasks", itemId, purpose);
      mkdirSync(worktree, { recursive: true });
      const profile = { agent: "claude" as const, model: null };
      const remote = sessionId
        ? options.remoteExecution?.agentForSession?.(sessionId, purpose)
        : undefined;
      const launch = remote
        ? {}
        : options.launch?.({ purpose, profile, role: "implementer", itemId, worktree, prompt });
      if (!remote && !launch) return null;
      let text = "";
      const result = await (remote ?? runAgent)({
        ...launch,
        profile,
        role: "implementer",
        itemId,
        runId: itemId,
        worktreePath: worktree,
        pawsRoot: options.pawsRoot,
        home: options.home,
        readOnly: true,
        checkpoint: false,
        prompt,
        signal,
        onEvent(event) {
          if (
            event.type === "session_update" &&
            event.update.sessionUpdate === "agent_message_chunk" &&
            event.update.content.type === "text"
          )
            text += event.update.content.text;
        },
      });
      if (result.errorMessage) throw new Error(result.errorMessage);
      try {
        return schema.safeParse(JSON.parse(text)).data ?? null;
      } catch {
        return null;
      }
    },
  });
}
