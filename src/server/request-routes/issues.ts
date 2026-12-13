export const routes: readonly string[] = `
/api/issues
/api/issues/:id
/api/issues/:id/attempts/:attempt/checks/:check/log
`
  .trim()
  .split("\n");
