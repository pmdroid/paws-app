export const routes: readonly string[] = `
/api/linear/artifacts/*
/api/linear/sessions
/api/integrations/hoot/v1/connection
/api/integrations/hoot/v1/issues
/api/integrations/hoot/v1/issues/:id
`
  .trim()
  .split("\n");
