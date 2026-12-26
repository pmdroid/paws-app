export const routes: readonly string[] = `
/api/webhook-setup/v1/redeem
/auth/github
/auth/github-app/callback
/auth/github-attribution/callback
/auth/github/callback
/auth/linear
/auth/linear/callback
/auth/linear/install/callback
/health
/setup
/webhooks
/webhooks/github
/webhooks/issues/*
/webhooks/linear
`
  .trim()
  .split("\n");
