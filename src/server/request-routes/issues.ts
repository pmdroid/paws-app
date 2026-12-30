export const routes: readonly string[] = `
/api/issues
/api/issues/:id
/api/issues/:id/attempts/:attempt/checks/:check/log
/api/issues/session-search
`
  .trim()
  .split("\n");
