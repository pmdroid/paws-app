import type { SlackChat, SlackChatTools, SlackModelSettings } from "../slack-model";
import type { ToolContext, ToolDependency, ToolGrants } from "../tool-grants";
import type { BoundTools, ToolRegistry } from "../tool-registry";
import type { SlackChannelChatLane } from "./threads";

export type SlackChatLaneTools = {
  grants: Pick<ToolGrants, "recheck">;
  registry: Pick<ToolRegistry, "bind">;
};

const sourceOf = ({ grantId, connectionId, operation, resource }: ToolDependency) =>
  `tool:${grantId}:${connectionId}:${operation}:${resource}`;

function chatTools(bound: BoundTools): SlackChatTools | undefined {
  if (!bound.definitions.length) return undefined;
  return {
    definitions: bound.definitions.map((definition) => ({
      ...definition,
    })) as SlackChatTools["definitions"],
    call: (name, args, { toolCallId, signal }) =>
      bound.call(name, args, { callId: toolCallId, signal }),
  };
}

export function slackChatLane(options: {
  chat: SlackChat;
  settings: Pick<SlackModelSettings, "route">;
  tools?: SlackChatLaneTools;
}): SlackChannelChatLane {
  const { chat, settings, tools } = options;
  return {
    async reply({ workspaceId, actor, requestId, attempt, snapshot, signal }) {
      const route = await settings.route(workspaceId);
      if (route.agent !== "api") return { status: "refused" };
      const { teamId, channelId, slackUserId, generation, policyRevision } = actor;
      const context: ToolContext = {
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
        modelProvider: route.provider,
        requestId,
      };
      const bound = tools ? await tools.registry.bind(context, { signal }) : null;
      const adapted = bound ? chatTools(bound) : undefined;
      const outcome = await chat.answer({
        workspaceId,
        requestId,
        attempt,
        question: snapshot.question,
        history: snapshot.history,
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
      if (tools && !(await tools.grants.recheck(context, dependencies, "publication")))
        return { status: "refused" };
      const sources = [...new Set(dependencies.map(sourceOf))].toSorted();
      return { status: "answered", text: outcome.text, sources };
    },
  };
}
