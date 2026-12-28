import {
  workspaceMemberUsable,
  WORKSPACE_REVOKED_RESPONSE,
  WORKSPACE_REVOKED_SIGN_IN,
} from "../db";
import type { WorkspaceMember } from "../db";

export const isWorkspaceAdmin = (role: string): boolean => role === "admin";

export type ActionActor = {
  id: string;
  member?: Pick<WorkspaceMember, "active" | "role" | "revokedAt"> | null;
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
  return canAct({ id: member.userId, member }, "delegate");
}

export function canAct(actor: ActionActor, action: ActorAction): ActorEligibility {
  if (!actor.id.trim() || actor.id === "unknown" || actor.id === "linear")
    return { allowed: false, reason: "Paws could not tell who is acting in this session." };
  const deny = (reason: string): ActorEligibility => ({ allowed: false, reason });
  const member = actor.member;
  if (member) {
    if (member.revokedAt !== null)
      return action === "delegate"
        ? { allowed: false, reason: WORKSPACE_REVOKED_RESPONSE, response: true }
        : deny(WORKSPACE_REVOKED_SIGN_IN);
    if (!workspaceMemberUsable(member))
      return deny("Your Paws workspace membership is not active.");
  }
  if ((action === "delegate" || action === "github") && !member)
    return {
      allowed: false,
      signIn: true,
      reason: "Sign in to Paws with GitHub and link your tracker account.",
    };
  if (typeof action === "object" && action.allowedIds && !action.allowedIds.includes(actor.id))
    return deny("Only the people named in this question may answer it.");
  return { allowed: true };
}
