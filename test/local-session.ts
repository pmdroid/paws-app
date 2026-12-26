/* Why: What `GET /api/auth/session` answers on a local Paws, for pages served by a script or test without the workspace server. */
export function localSessionResponse(csrfToken = "fixture"): Response {
  return Response.json({
    mode: "local",
    signIn: null,
    role: "admin",
    userId: "owner",
    user: { name: "Owner", email: "owner@paws.invalid" },
    workspaceId: "workspace",
    csrfToken,
    workspaces: [{ id: "workspace", name: "Paws", role: "admin" }],
    setup: { repositories: 0, complete: true },
  });
}
