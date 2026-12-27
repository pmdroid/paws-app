export const routes: readonly string[] = `
/api/webhook-setup/v1/redeem
/auth/admin
/auth/github
/auth/github-app/callback
/auth/github-attribution/callback
/auth/github/callback
/health
/setup
/webhooks
/webhooks/events/:workspace/:source
/webhooks/github
/webhooks/issues/*
/webhooks/linear
`
  .trim()
  .split("\n");
