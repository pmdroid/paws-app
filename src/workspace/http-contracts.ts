import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";

const text = z.string();
const number = z.number();
const role = z.enum(["admin", "member"]);
const memberError = {
  error: ({ input }: { input?: unknown }) => {
    if (typeof input !== "object" || !input || Array.isArray(input))
      return "Invalid workspace settings.";
    return "revoked" in input
      ? "Choose a workspace member and set revoked to true or false."
      : "Choose a workspace member and role.";
  },
};
const member = z.object({
  id: text,
  name: text,
  email: text,
  role,
  active: number,
  revokedAt: number.nullable(),
  revokedBy: text.nullable(),
  revokedByName: text.nullable(),
  lastSignInAt: number.nullable(),
  runners: number,
  openItems: number,
});
const entry = z.object({
  id: number,
  actorId: text.nullable(),
  actorName: text.nullable(),
  action: text,
  subject: text,
  createdAt: number,
});
const invite = z.object({
  id: text,
  githubLogin: text,
  role,
  invitedBy: text,
  invitedByName: text,
  createdAt: number,
});
const decision = z.object({
  id: text,
  questionId: text,
  statement: text,
  scopeGlobs: z.array(text),
  tags: z.array(text),
  revision: number,
  retiredAt: number.nullable(),
  author: text,
  source: text,
  repository: text,
  shown: number,
  accepted: number,
});
const answer = z.object({
  id: text,
  body: text,
  answer: text,
  author: text,
  sessionId: text,
  repository: text,
});
const repository = z.object({ repository: text, teamId: text });
const workspace = z.object({ id: text, name: text, role });
const ok = z.object({ ok: z.literal(true) });
const auth = {
  401: errorBody.extend({
    signIn: z.literal("github").optional(),
    configured: z.boolean().optional(),
  }),
  403: errorBody,
  503: errorBody,
};
const write = { 200: ok, 400: errorBody, ...auth };
const invitations = { ...auth, 404: errorBody, 409: errorBody };
const path = "/api/workspaces";
const progress = z.strictObject({
  status: z.enum(["active", "paused", "complete"]),
  resumeAt: z.enum([
    "workflow",
    "workspace",
    "webhooks",
    "host",
    "tracker",
    "agents",
    "connections",
    "review",
  ]),
  preset: z.enum(["local", "host", "tracker"]),
});
const membersPath = "/api/workspaces/members";
const invites = "/api/workspaces/invites";
const repositories = "/api/workspaces/repositories";
const decisions = "/api/workspaces/decisions";
export const workspaceContracts = {
  onboarding: route({
    method: "PUT",
    path: "/api/setup/onboarding",
    summary: "Save onboarding progress",
    request: progress.extend({ expectedRevision: z.int().positive(), workspaceId: text, role }),
    responses: {
      ...auth,
      400: errorBody,
      409: errorBody,
      200: progress.extend({ revision: z.int() }),
    },
  }),
  list: route({
    method: "GET",
    path,
    summary: "List workspaces",
    responses: { 200: z.object({ workspaces: z.array(workspace) }), ...auth },
  }),
  select: route({
    method: "POST",
    path: "/api/workspaces/select",
    summary: "Select a workspace",
    request: z.strictObject({ workspaceId: text }),
    responses: { 200: ok, ...auth },
  }),
  logout: route({
    method: "POST",
    path: "/api/auth/logout",
    summary: "Sign out",
    responses: { 200: ok, ...auth },
  }),
  members: route({
    method: "GET",
    path: membersPath,
    summary: "List workspace members",
    responses: { 200: z.object({ members: z.array(member) }), ...auth },
  }),
  changeMember: route({
    method: "PUT",
    path: membersPath,
    summary: "Change a workspace member’s role or access",
    request: z.union(
      [
        z.strictObject({ userId: text, role }, memberError),
        z.strictObject({ userId: text, revoked: z.boolean() }, memberError),
      ],
      memberError,
    ),
    responses: write,
  }),
  audit: route({
    method: "GET",
    path: "/api/workspaces/audit",
    summary: "Read workspace audit history",
    responses: {
      200: z.object({ entries: z.array(entry), nextBefore: number.nullable() }),
      400: errorBody,
      ...auth,
    },
  }),
  repositories: route({
    method: "GET",
    path: repositories,
    summary: "List workspace repositories",
    responses: { 200: z.object({ repositories: z.array(repository) }), ...auth },
  }),
  replace: route({
    method: "PUT",
    path: repositories,
    summary: "Replace workspace repositories",
    request: z.strictObject({
      repositories: z
        .array(
          z.strictObject({
            repository: text.regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
            teamId: z.unknown().optional(),
          }),
        )
        .max(100),
    }),
    responses: write,
  }),
  invites: route({
    method: "GET",
    path: invites,
    summary: "List pending invites",
    responses: { 200: z.object({ invites: z.array(invite) }), ...invitations },
  }),
  invite: route({
    method: "POST",
    path: invites,
    summary: "Invite a GitHub user",
    request: z.strictObject({ login: text, role: role.optional() }),
    responses: { ...write, ...invitations },
  }),
  revoke: route({
    method: "PUT",
    path: invites,
    summary: "Revoke an invite",
    request: z.strictObject({ inviteId: text, revoked: z.literal(true) }),
    responses: { ...write, ...invitations },
  }),
  decisions: route({
    method: "GET",
    path: decisions,
    summary: "List decisions and eligible answers",
    responses: {
      200: z.object({ decisions: z.array(decision), answers: z.array(answer) }),
      ...auth,
    },
  }),
  decide: route({
    method: "POST",
    path: decisions,
    summary: "Save or retire a decision",
    request: z.strictObject({
      id: text.optional(),
      questionId: text.optional(),
      revision: z.int().optional(),
      retire: z.boolean().optional(),
      statement: z.unknown().optional(),
      scopeGlobs: z.unknown().optional(),
      tags: z.unknown().optional(),
    }),
    responses: { 200: z.object({ id: text }), 400: errorBody, ...auth },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(workspaceContracts);
