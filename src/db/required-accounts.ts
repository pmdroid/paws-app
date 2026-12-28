import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { RunnerAgentIdSchema } from "../runner-protocol";
import { accountTypeAllowed, personalSignInsSteps } from "./agent-accounts";
import { agentFacts } from "./agent-id";
import type { Q } from "./db";
import { enqueueRunnerSetupChecksSteps } from "./runner-setup-hold";
import { readSettingSteps, updateSettingSteps } from "./settings";
import {
  auditWorkspaceAccessSteps,
  workspaceMemberUsable,
  workspaceMemberUsableWhere,
} from "./workspace";
import { listWorkspaceMembersSteps } from "./workspace-auth";

const requirement = z.enum(["subscription", "api_key", "either"]);
const requirements = z.record(RunnerAgentIdSchema, requirement);
export const RequiredAccountsChange = z.strictObject({ requirements });
export type AccountRequirements = z.infer<typeof requirements>;
type SignIn = { type: "subscription" | "api_key" | null; expired: boolean };

export function accountRequirementState(accounts: SignIn[], required: z.infer<typeof requirement>) {
  let state: "missing" | "wrong_type" | "expired" = "missing";
  for (const account of accounts) {
    if (accountTypeAllowed(required === "either" ? undefined : required, account.type)) {
      if (!account.expired) return "ready";
      state = "expired";
    } else if (state === "missing") state = "wrong_type";
  }
  return state;
}

const key = (workspaceId: string) => `required-accounts:${workspaceId}`;

export function* readRequiredAccountsSteps(q: Q, workspaceId: string) {
  const stored = yield* readSettingSteps(q, key(workspaceId));
  return stored === null ? {} : requirements.parse(JSON.parse(stored));
}

export function* viewerAccountNeedsSteps(q: Q, workspaceId: string, userId: string) {
  const rules = Object.entries(yield* readRequiredAccountsSteps(q, workspaceId));
  if (!rules.length) return {};
  const own = (yield* personalSignInsSteps(q, workspaceId)).filter((row) => row.userId === userId);
  const accountNeeds = rules.flatMap(([agent, type]) => {
    // Why: Nobody can sign in to an agent whose plugin isn't installed.
    if (!agentFacts(q, agent)) return [];
    const state = accountRequirementState(
      own.filter((row) => row.agent === agent),
      type,
    );
    return state === "ready" ? [] : [{ agent, type, state }];
  });
  return { accountNeeds };
}

export function* requiredAccountsViewSteps(
  q: Q,
  principal: { workspaceId: string; userId: string },
  suggested: string[],
  change?: AccountRequirements,
) {
  const { workspaceId, userId } = principal;
  const m = q.t.workspaceMember;
  const admin = yield* q.one(
    q.orm
      .select({ id: m.userId })
      .from(m)
      .where(
        and(
          eq(m.workspaceId, workspaceId),
          eq(m.userId, userId),
          eq(m.role, "admin"),
          workspaceMemberUsableWhere(m),
        ),
      )
      .for("share"),
  );
  if (!admin) return null;
  if (change) {
    yield* updateSettingSteps(q, key(workspaceId), () => JSON.stringify(change));
    // Why: A looser rule can be all that waiting work needs.
    yield* enqueueRunnerSetupChecksSteps(q, Date.now());
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId,
      userId,
      action: "settings.required-accounts",
      subject: Object.keys(change).length
        ? "Updated required personal accounts"
        : "Cleared required personal accounts",
      now: Date.now(),
    });
  }
  const saved = change ?? (yield* readRequiredAccountsSteps(q, workspaceId));
  const effective: AccountRequirements = Object.keys(saved).length
    ? saved
    : Object.fromEntries(suggested.map((agent) => [agent, "either"]));
  const byUser = new Map<string, Map<string, SignIn[]>>();
  for (const { userId: owner, agent, type, expired } of yield* personalSignInsSteps(
    q,
    workspaceId,
  )) {
    const byAgent = byUser.get(owner) ?? new Map<string, SignIn[]>();
    const accounts = byAgent.get(agent) ?? [];
    accounts.push({ type, expired });
    byAgent.set(agent, accounts);
    byUser.set(owner, byAgent);
  }
  const members = (yield* listWorkspaceMembersSteps(q, workspaceId))
    .filter((member) => workspaceMemberUsable(member) && String(member.role) !== "observer")
    .map(({ id, name }) => ({
      id,
      name,
      states: Object.fromEntries(
        Object.entries(effective).map(([agent, required]) => [
          agent,
          accountRequirementState(byUser.get(id)?.get(agent) ?? [], required!),
        ]),
      ),
    }));
  return { requirements: saved, suggested, members };
}
