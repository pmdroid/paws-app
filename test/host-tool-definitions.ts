import type { RunAgentOptions } from "../src/acp";
import { commandTools } from "../src/runner-worker";
import { HostToolDefinitionsSchema } from "../src/runner-protocol";

export const validHostToolDefinitions = (definitions: unknown) =>
  HostToolDefinitionsSchema.safeParse(definitions).success;

export function runnerTools(
  agent: "claude" | "codex" | "opencode",
  host: NonNullable<RunAgentOptions["hostTools"]>,
  oldNames: readonly string[] = [],
) {
  const tools = HostToolDefinitionsSchema.parse([
    ...host.definitions,
    ...oldNames.map((name) => ({ name, description: "Previous tool", inputSchema: {} })),
  ]);
  const pending = new Map<string, { name: string; arguments: Record<string, unknown> }>();
  return commandTools(
    {
      id: "01K00000000000000000000000",
      type: "run",
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: 0,
      expiresAt: 1,
      runId: "run",
      itemId: "item",
      generation: 1,
      repository: {
        id: "fixture/repo",
        baseSha: "b".repeat(40),
      },
      profile: { agent, model: null },
      prompt: "Read an issue.",
      tools,
    },
    (event) => pending.set(event.requestId, event),
    async (requestId) => {
      const request = pending.get(requestId)!;
      pending.delete(requestId);
      return { answer: JSON.stringify(await host.call(request.name, request.arguments)) };
    },
    undefined,
  ).hostTools!;
}
