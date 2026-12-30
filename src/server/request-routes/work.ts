export const routes: readonly string[] = `
/api/issue-starts
/api/work
/api/work/archive
/api/work/files
/api/work/files/:id
/api/work/local-change
/api/work/project-routes
/api/work/proposals
/api/work/relations
/api/work/schedules
/api/work/schedules/:id
/api/work/templates
/api/work/templates/:id
`
  .trim()
  .split("\n");
