export const routes: readonly string[] = `
/api/integrations/hoot/v1/connection
/api/integrations/hoot/v1/issues
/api/integrations/hoot/v1/issues/:id
/api/linear/artifacts/*
/api/linear/sessions
`
  .trim()
  .split("\n");
