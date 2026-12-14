import type { SlackChat, SlackChatTools, SlackModelSettings } from "../slack-model";
import type { ToolContext, ToolDependency, ToolGrants } from "../tool-grants";
import type { BoundTools, ToolRegistry } from "../tool-registry";
import type { SlackChannelActor } from "./actor";
import type { SlackChannelChatLane } from "./threads";

export type SlackChatLaneTools = {
  grants: Pick<ToolGrants, "recheck">;
  registry: Pick<ToolRegistry, "bind">;
};

const NOTES_INSTRUCTIONS =
  ' After your answer you may add one fenced block tagged `paws-notes` holding a JSON list of facts a later question in this thread could use, each `{"kind": "observation" | "guess" | "decision", "text": "..."}`: decisions, open questions and references, never names of people, secrets, customer data or raw tool output. Paws removes the block before posting.';

const sourceOf = ({ grantId, connectionId, operation, resource }: ToolDependency) =>
  `tool:${grantId}:${connectionId}:${operation}:${resource}`;

function dependencyOf(source: string): ToolDependency | null {
  const [kind, grantId, connectionId, operation, ...rest] = source.split(":");
  const resource = rest.join(":");
  if (kind !== "tool" || !grantId || !connectionId || !operation || !resource) return null;
  return { grantId, connectionId, operation, resource };
}

function contextOf(
  workspaceId: string,
  actor: SlackChannelActor,
  modelProvider: string,
  requestId: string,
): ToolContext {
  const { teamId, channelId, slackUserId, generation, policyRevision } = actor;
  return {
    workspaceId,
    actor: { kind: "slack_channel", teamId, slackUserId },
    destination: {
      kind: "slack_channel",
      teamId,
      channelId,
      external: false,
      generation,
      revision: policyRevision,
    },
    modelProvider,
    requestId,
  };
}

function chatTools(bound: BoundTools, routed: () => Promise<boolean>): SlackChatTools | undefined {
  if (!bound.definitions.length) return undefined;
  return {
    definitions: bound.definitions.map((definition) => ({
      ...definition,
    })) as SlackChatTools["definitions"],
    call: async (name, args, { toolCallId, signal }) => {
      if (!(await routed())) throw new Error("The Slack model provider changed.");
      return bound.call(name, args, { callId: toolCallId, signal });
    },
  };
}

export function slackChatLane(options: {
  chat: SlackChat;
  settings: Pick<SlackModelSettings, "route">;
  tools?: SlackChatLaneTools;
}): SlackChannelChatLane {
  const { chat, settings, tools } = options;
  const provider = async (workspaceId: string) => {
    const route = await settings.route(workspaceId);
    return route.agent === "api" ? route.provider : null;
  };
  return {
    async current({ workspaceId, actor, requestId, sources }) {
      const dependencies = sources.map(dependencyOf);
      if (!tools || dependencies.some((dependency) => dependency === null)) return false;
      const modelProvider = await provider(workspaceId);
      if (!modelProvider) return false;
      const context = contextOf(workspaceId, actor, modelProvider, requestId);
      return tools.grants.recheck(context, dependencies as ToolDependency[], "publication");
    },
    async reply({ workspaceId, actor, requestId, attempt, snapshot, signal }) {
      const route = await settings.route(workspaceId);
      if (route.agent !== "api") return { status: "refused" };
      const context = contextOf(workspaceId, actor, route.provider, requestId);
      const routed = async () => (await provider(workspaceId)) === route.provider;
      const bound = tools ? await tools.registry.bind(context, { signal }) : null;
      const adapted = bound ? chatTools(bound, routed) : undefined;
      const outcome = await chat.answer({
        workspaceId,
        requestId,
        attempt,
        question: snapshot.question,
        history: snapshot.history,
        notes: snapshot.notes,
        instructions: NOTES_INSTRUCTIONS,
        ...(adapted ? { tools: adapted } : {}),
        signal,
      });
      if (outcome.status === "failed") {
        if (outcome.failure === "cancelled") return { status: "stopped" };
        return { status: outcome.retryable ? "failed" : "refused" };
      }
      const dependencies = (bound?.dependencies() ?? []).map(
        ({ grantId, connectionId, operation, resource }) => ({
          grantId,
          connectionId,
          operation,
          resource,
        }),
      );
      if (!(await routed())) return { status: "refused" };
      if (tools && !(await tools.grants.recheck(context, dependencies, "publication")))
        return { status: "refused" };
      const sources = [...new Set(dependencies.map(sourceOf))].toSorted();
      const notes = outcome.notes ?? [];
      return { status: "answered", text: outcome.answer, sources, notes };
    },
  };
}
