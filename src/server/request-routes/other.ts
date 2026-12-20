export const routes: readonly string[] = `
/auth/github-app/callback
/auth/github-attribution/callback
/auth/linear
/auth/linear/callback
/auth/linear/install/callback
/health
/onboard/*
/onboard/:id
/onboard/:id/github
/setup
/webhooks
/webhooks/github
/webhooks/linear
`
  .trim()
  .split("\n");
