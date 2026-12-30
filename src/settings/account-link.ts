import type { Db } from "../db";
import { pluginIdOf, readScopedPluginSettingsSteps } from "../plugin-settings";
import type { CodeHostPlugin } from "../plugins";
import type { GitHubAccount } from "../workspace";
import type { AccountLink } from "./plugin-parts";

const AS_MEMBER = "pullRequestsAsMember";

/* Invariant: The saved choice of one member, false for a code host that doesn't offer it. */
export async function opensPullRequestsAsMember(
  store: Db,
  host: CodeHostPlugin | null,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  if (!host?.definition.settings) return false;
  const target = { definition: host.definition, workspaceId, scope: "member" } as const;
  const own = await store.run((q) => readScopedPluginSettingsSteps(q, target, [userId]));
  return own?.rows[0]?.effective[AS_MEMBER] === true;
}

/* Security: The buttons of a member's account at the code host. The answers name the account and never hold its authorization. */
export function codeHostAccountLink(
  host: CodeHostPlugin | null,
  account: (workspaceId: string, userId: string) => Promise<GitHubAccount>,
): ReadonlyMap<string, AccountLink> {
  if (!host) return new Map();
  const { definition, label } = host;
  const link: AccountLink = {
    async settingsStatus({ workspaceId, memberId, values }) {
      const own = await account(workspaceId, memberId!);
      const { notConfigured, identity, authorized } = await own.read();
      const facts: { name: string; text: string }[] = [];
      if (identity)
        facts.push(
          { name: "Linked account", text: `@${identity.login}` },
          { name: "Public name for credit", text: identity.name },
        );
      if (notConfigured) facts.push({ name: "Setup", text: notConfigured });
      else if (identity && values[AS_MEMBER] === true)
        facts.push({
          name: "Pull requests as you",
          text: authorized ? "On" : `Not yet. Link again, so that ${label} lets Paws open them.`,
        });
      return { connected: identity !== null, facts };
    },
    async runAction(id, { workspaceId, memberId }, setCookie) {
      const own = await account(workspaceId, memberId!);
      const pressed = definition.settings?.actions?.find((action) => action.id === id);
      if (pressed?.kind !== "connect") {
        await own.unlink();
        return { kind: "message", text: `Your ${label} account is unlinked.` };
      }
      const started = await own.link();
      if ("notConfigured" in started) return { kind: "message", text: started.notConfigured };
      setCookie(started.cookie);
      return { kind: "open", url: started.authorizeUrl };
    },
    async saved({ workspaceId, memberId, values }) {
      if (values[AS_MEMBER] !== true) await (await account(workspaceId, memberId)).forgetGrant();
    },
  };
  return new Map([[pluginIdOf(definition), link]]);
}
