export const routes: readonly string[] = `
/api/integrations/hoot/v1/connection
/api/integrations/hoot/v1/issues
/api/integrations/hoot/v1/issues/:id
/api/integrations/hoot/v1/links/authorize/:id
/api/integrations/hoot/v1/links/current
/api/integrations/hoot/v1/links/exchange
/api/integrations/hoot/v1/links/revoke
/api/integrations/hoot/v1/links/start
/api/integrations/hoot/v1/work
/api/integrations/hoot/v1/work/:id
/api/integrations/:app/v1/:path
/api/integrations/:app/v1/links/authorize/:id
/api/linear/artifacts/*
/api/linear/sessions
`
  .trim()
  .split("\n");
