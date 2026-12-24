export const routes: readonly string[] = `
/api/workspaces
/api/workspaces/audit
/api/workspaces/decisions
/api/workspaces/github-app
/api/workspaces/github-app/webhook-secret
/api/workspaces/github-attribution
/api/workspaces/github-connect
/api/workspaces/github-integration
/api/workspaces/github-setup
/api/workspaces/invites
/api/workspaces/members
/api/workspaces/repositories
/api/workspaces/select
`
  .trim()
  .split("\n");
