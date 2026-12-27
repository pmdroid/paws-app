import {
  workspaceMemberUsable,
  WORKSPACE_REVOKED_RESPONSE,
  WORKSPACE_REVOKED_SIGN_IN,
} from "../db";
import type { WorkspaceMember } from "../db";
import type { LinearMemberIdentity } from "../linear";

export const isWorkspaceAdmin = (role: string): boolean => role === "admin";

export const LINEAR_GUEST_REFUSAL = "Linear guests can't use Paws.";

/* Why: By name, because the runner loads this module and its archive holds no plugin package. */
export const isLinearEntityNotFound = (error: unknown): boolean =>
  error instanceof Error && error.name === "LinearEntityNotFoundError";

export type ActionActor = {
  id: string;
  identity?: LinearMemberIdentity;
  member?: Pick<WorkspaceMember, "active" | "role" | "teamIds" | "revokedAt"> | null;
  teamId?: string;
};
export type ActorAction =
  | "prompt"
  | "delegate"
  | "github"
  | { kind: "answer"; allowedIds?: readonly (string | null)[] };
export type ActorEligibility =
  | { allowed: true }
  | { allowed: false; reason: string; signIn?: true; response?: true };

export function canStartWork(member: WorkspaceMember | null): ActorEligibility {
  if (!member)
    return { allowed: false, reason: "Only members of this Paws workspace can start work." };
  if (member.role !== "admin" && member.role !== "member")
    return { allowed: false, reason: "Only admins and members can add or start work." };
  return canAct({ id: member.linearUserId ?? member.userId, member }, "delegate");
}

export function canAct(actor: ActionActor, action: ActorAction): ActorEligibility {
  if (!actor.id.trim() || actor.id === "unknown" || actor.id === "linear")
    return { allowed: false, reason: "Paws could not tell who is acting in this session." };
  const deny = (reason: string): ActorEligibility => ({ allowed: false, reason });
  const identity = actor.identity;
  if (identity) {
    if (identity.userId !== actor.id)
      return deny("Linear returned a different person for this session.");
    if (!identity.active) return deny("Your Linear account is not active.");
    if (identity.guest) return deny(LINEAR_GUEST_REFUSAL);
    if (actor.teamId && !identity.teamIds.includes(actor.teamId))
      return deny("You are not a member of this issue's Linear team.");
  }
  const member = actor.member;
  if (member) {
    if (member.revokedAt !== null)
      return action === "delegate"
        ? { allowed: false, reason: WORKSPACE_REVOKED_RESPONSE, response: true }
        : deny(WORKSPACE_REVOKED_SIGN_IN);
    if (!workspaceMemberUsable(member))
      return deny("Your Paws workspace membership is not active.");
    if (actor.teamId && !member.teamIds.includes(actor.teamId))
      return deny("You are not a member of this issue's Linear team.");
  }
  if ((action === "delegate" || action === "github") && !member)
    return {
      allowed: false,
      signIn: true,
      reason: "It waits until you sign in to Paws with your Linear account.",
    };
  if (typeof action === "object" && action.allowedIds && !action.allowedIds.includes(actor.id))
    return deny("Only the people named in this question may answer it.");
  return { allowed: true };
}
