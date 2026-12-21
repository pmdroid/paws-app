export const routes: readonly string[] = `
/.well-known/oauth-authorization-server
/.well-known/oauth-protected-resource
/.well-known/oauth-protected-resource/mcp
/api/mcp-connections
/api/mcp-connections/revoke
/mcp
/oauth/authorize
/oauth/register
/oauth/revoke
/oauth/token
`
  .trim()
  .split("\n");
