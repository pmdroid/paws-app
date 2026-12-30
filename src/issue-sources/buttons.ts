import {
  TRACKER_BUTTONS,
  vmSettingValues,
  type IssueSource,
  type PluginActionContext,
  type PluginActionResult,
  type PluginSettingsStatus,
} from "../plugins";
import type { PluginCaller } from "../settings";
import { issueSourceCallbackPath } from "./routes";
import type { IssueSources } from "./sources";

type Buttons = Pick<
  IssueSources,
  | "settingsOf"
  | "status"
  | "linkProblem"
  | "check"
  | "connect"
  | "disconnect"
  | "identity"
  | "identities"
>;

const message = (text: string): PluginActionResult => ({ kind: "message", text });

/* Security: A sign-in uses only what is saved, so a form with other values or secrets has to be saved first. */
async function unsaved(sources: Buttons, source: IssueSource, context: PluginActionContext) {
  const saved = await sources.settingsOf(source, context.workspaceId);
  const { values } = vmSettingValues(source.definition, context.values);
  return !(
    Bun.deepEquals(values, saved.values) &&
    Bun.deepEquals(new Map(context.secrets), new Map(saved.secrets))
  );
}

/* Why: Paws keeps a tracker's connection and its account links, so it answers these buttons itself. */
function buttonsOf(sources: Buttons, source: IssueSource) {
  const { definition, label } = source;
  const { name } = definition;

  async function press(
    id: string,
    context: PluginActionContext,
    { userId, admin, origin }: PluginCaller,
  ): Promise<PluginActionResult> {
    if (!TRACKER_BUTTONS.includes(id)) return source.runAction!(id, context);
    const { workspaceId } = context;
    const callbackUrl = origin + issueSourceCallbackPath(name);
    if (id === "link" || id === "unlink") {
      const done = await sources.identity(workspaceId, userId, name, callbackUrl, id);
      if (typeof done === "string") return { kind: "open", url: done };
      return message(
        done
          ? `Your ${label} account is no longer linked.`
          : `Paws can't link accounts here. An admin has to connect ${label} with a sign-in first.`,
      );
    }
    // Security: A plugin can open its buttons to members, but the workspace's connection stays with admins.
    if (!admin) return message("Only a workspace admin can do this.");
    if (id === "disconnect") {
      const done = await sources.disconnect(workspaceId, name);
      return message(done.ok ? `${label} is disconnected.` : done.message);
    }
    if (await unsaved(sources, source, context)) return message("Save your changes first.");
    if (id === "check") return sources.check(workspaceId, name);
    const outcome = await sources.connect(workspaceId, name, { userId, callbackUrl });
    if (!outcome.ok) return message(outcome.message);
    return outcome.kind === "redirect"
      ? { kind: "open", url: outcome.url }
      : message(`${label} is connected.`);
  }

  async function connection({
    workspaceId,
    memberId,
  }: PluginActionContext): Promise<PluginSettingsStatus> {
    if (memberId === undefined) return sources.status(workspaceId, name);
    const known = (await sources.identities(workspaceId, memberId)).find(
      ({ source: entry }) => entry === name,
    );
    if (!known)
      return {
        connected: false,
        facts: [
          {
            name: label,
            text: "An admin has to set up the sign-in for members on the plugin's page first.",
          },
        ],
      };
    // Why: The same sign-in can come back twice. The second one fails after the first linked the account.
    const problem = known.linked ? null : sources.linkProblem(workspaceId, name, memberId);
    return {
      connected: known.linked,
      facts: problem === null ? [] : [{ name: label, text: problem }],
    };
  }

  async function settingsStatus(context: PluginActionContext): Promise<PluginSettingsStatus> {
    const [{ connected, facts = [] }, own] = await Promise.all([
      connection(context),
      source.settingsStatus?.(context),
    ]);
    return { connected, facts: [...facts, ...(own?.facts ?? [])] };
  }

  return {
    definition,
    press,
    settingsStatus,
    ...(source.runAction ? { runAction: source.runAction.bind(source) } : {}),
  };
}

export function trackerButtons(sources: Buttons & Pick<IssueSources, "plugins">) {
  return sources.plugins.map((source) => buttonsOf(sources, source));
}
