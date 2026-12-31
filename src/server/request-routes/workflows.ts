export const routes: readonly string[] = `
/api/workflows
/api/workflows/read
/api/workflows/runs
/api/workflows/runs/:run
/api/workflows/settings
/api/workflows/source
/api/workflows/teams/:team
/api/workflows/waiting
`
  .trim()
  .split("\n");
